"""Choose a responsive, idle local channel for this {{ .Values.client.runner.clientAlias }} CI download. No TLS termination."""
import asyncio
import signal
import time

PORTS = ({{ range $i, $v := .Values.client.channels }}{{ if $i }}, {{ end }}{{ $v.port }}{{ end }})
CHECK = b"GET /ready HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"
ALLOWED = {method + b" HTTP/1." + minor + b"\r\n" for method in (
    b"CONNECT github.com:443", b"CONNECT release-assets.githubusercontent.com:443", b"GET /ready"
) for minor in (b"0", b"1")}
busy = {port: 0 for port in PORTS}
last = {port: 0.0 for port in PORTS}
clients = set()


async def local(port):
    return await asyncio.open_connection("127.0.0.1", port, limit=65536)


async def ping(port):
    writer = None
    try:
        async with asyncio.timeout(3.0):
            reader, writer = await local(port)
            writer.write(CHECK)
            await writer.drain()
            if (await reader.readline()).split()[1:2] == [b"200"]:
                return port
    except (OSError, ValueError, TimeoutError):
        pass
    finally:
        if writer:
            writer.close()
    return None


async def choose():
    # Prefer an idle link. Race only fixed readiness GETs, never the user's request.
    probes = {asyncio.create_task(ping(p)) for p in PORTS}
    waiters = probes.copy()
    healthy = []
    try:
        while waiters:
            done, waiters = await asyncio.wait(waiters, return_when=asyncio.FIRST_COMPLETED,
                                               timeout=0.12 if healthy else None)
            healthy.extend(t.result() for t in done if t.result())
            if not done or any(busy[p] == 0 for p in healthy):
                break
        if not healthy:
            return None
        port = min(healthy, key=lambda p: (busy[p], last[p]))
        busy[port] += 1
        last[port] = time.monotonic()
        return port
    finally:
        for task in waiters:
            task.cancel()


async def copy(reader, writer):
    while data := await reader.read(65536):
        writer.write(data)
        await writer.drain()
    if writer.can_write_eof():
        writer.write_eof()


async def serve(reader, writer):
    if len(clients) >= 64:
        writer.close()
        return
    me = asyncio.current_task()
    clients.add(me)
    port = upstream = None
    pipes = []
    try:
        line = await asyncio.wait_for(reader.readline(), 8)
        if line not in ALLOWED:
            writer.write(b"HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
            await writer.drain()
            return
        port = await choose()
        if port is None:
            writer.write(b"HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
            await writer.drain()
            return
        if line.startswith(b"GET "):
            # A successful ping has reached the {{ .Values.client.runner.egressAlias }} policy and checked the exit pool.
            writer.write(b"HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
            await writer.drain()
            return
        remote, upstream = await asyncio.wait_for(local(port), 1)
        upstream.write(line)
        pipes = [asyncio.create_task(copy(reader, upstream)), asyncio.create_task(copy(remote, writer))]
        done, _ = await asyncio.wait(pipes, timeout=610, return_when=asyncio.FIRST_COMPLETED)
        # A client half-close can still have a pending response.
        if pipes[0] in done and not pipes[0].exception() and not pipes[1].done():
            await asyncio.wait({pipes[1]}, timeout=10)
    except (OSError, ValueError, TimeoutError):
        pass
    finally:
        for p in pipes:
            p.cancel()
        if port is not None:
            busy[port] -= 1
        writer.close()
        if upstream:
            upstream.close()
        clients.discard(me)
        if pipes:
            await asyncio.gather(*pipes, return_exceptions=True)


async def main():
    stopping = asyncio.Event()
    asyncio.get_running_loop().add_signal_handler(signal.SIGTERM, stopping.set)
    async with await asyncio.start_server(serve, "0.0.0.0", {{ .Values.servicePort }}, limit=65536, backlog=64):
        await stopping.wait()
    if clients:
        await asyncio.wait(set(clients), timeout=125)


if __name__ == "__main__":
    asyncio.run(main())
