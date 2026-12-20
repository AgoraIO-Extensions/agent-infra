import { closeSync } from "node:fs";
import type { LibraryHandle } from "koffi";

const AF_NETLINK = 16;
const AF_UNIX = 1;
const SOCK_RAW_CLOEXEC = 3 | 0o2000000;
const NETLINK_SOCK_DIAG = 4;
const SOCK_DIAG_BY_FAMILY = 20;
const NLM_F_REQUEST = 1;
const UDIAG_SHOW_PEER = 4;
const UNIX_DIAG_PEER = 2;
const SOCK_STREAM = 1;
const TCP_ESTABLISHED = 1;
const MSG_DONTWAIT = 0x40;
const UINT32_MAX = 0xffffffff;

function peerInode(libc: LibraryHandle, local: number): number | undefined {
	const socket = libc.func("int socket(int family, int type, int protocol)");
	const sendto = libc.func(
		"long sendto(int fd, const void *bytes, unsigned long size, int flags, const void *address, unsigned int addressLength)",
	);
	const recvfrom = libc.func(
		"long recvfrom(int fd, void *bytes, unsigned long size, int flags, void *address, void *addressLength)",
	);
	const fd: number = socket(AF_NETLINK, SOCK_RAW_CLOEXEC, NETLINK_SOCK_DIAG);
	if (fd < 0) return;

	try {
		// Linux nlmsghdr (16 bytes) followed by unix_diag_req (24 bytes).
		const request = Buffer.alloc(40);
		request.writeUInt32LE(request.length, 0);
		request.writeUInt16LE(SOCK_DIAG_BY_FAMILY, 4);
		request.writeUInt16LE(NLM_F_REQUEST, 6);
		request.writeUInt32LE(1, 8);
		request.writeUInt8(AF_UNIX, 16);
		request.writeUInt32LE(local, 24);
		request.writeUInt32LE(UDIAG_SHOW_PEER, 28);
		request.writeUInt32LE(UINT32_MAX, 32);
		request.writeUInt32LE(UINT32_MAX, 36);

		const kernel = Buffer.alloc(12);
		kernel.writeUInt16LE(AF_NETLINK, 0);
		if (
			sendto(fd, request, request.length, 0, kernel, kernel.length) !==
			request.length
		)
			return;

		const answer = Buffer.alloc(256);
		const sender = Buffer.alloc(kernel.length);
		const senderLength = Buffer.alloc(4);
		senderLength.writeUInt32LE(sender.length);
		const received: number = recvfrom(
			fd,
			answer,
			answer.length,
			MSG_DONTWAIT,
			sender,
			senderLength,
		);
		const messageLength = answer.readUInt32LE(0);
		if (
			received <= 32 ||
			received >= answer.length ||
			senderLength.readUInt32LE() !== kernel.length ||
			!sender.equals(kernel) ||
			messageLength < 32 ||
			messageLength > received ||
			answer.readUInt16LE(4) !== SOCK_DIAG_BY_FAMILY ||
			answer.readUInt32LE(8) !== 1 ||
			answer[16] !== AF_UNIX ||
			answer[17] !== SOCK_STREAM ||
			answer[18] !== TCP_ESTABLISHED ||
			answer.readUInt32LE(20) !== local
		)
			return;

		// The attributes follow the 16-byte unix_diag_msg and align to 4 bytes.
		let offset = 32;
		while (offset + 4 <= messageLength) {
			const length = answer.readUInt16LE(offset);
			if (length < 4 || offset + length > messageLength) return;
			if (answer.readUInt16LE(offset + 2) === UNIX_DIAG_PEER) {
				return length === 8 ? answer.readUInt32LE(offset + 4) : undefined;
			}
			offset += (length + 3) & ~3;
		}
	} finally {
		closeSync(fd);
	}
}

export function areConnectedUnixStreamEnds(
	libc: LibraryHandle,
	left: bigint,
	right: bigint,
) {
	return (
		left > 0n &&
		right > 0n &&
		left !== right &&
		left <= BigInt(UINT32_MAX) &&
		right <= BigInt(UINT32_MAX) &&
		peerInode(libc, Number(left)) === Number(right) &&
		peerInode(libc, Number(right)) === Number(left)
	);
}
