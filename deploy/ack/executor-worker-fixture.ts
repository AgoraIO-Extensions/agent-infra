// Synthetic, keyless-on-disk deployment fixture shared by source and image loader checks.
export type FixtureApproval = { schemaVersion: 2; imageDigest: string; verificationRef: string };

export function syntheticWorkerModule({
	kubeconfig, namespace, existingApprovals,
}: { kubeconfig: string; namespace: string; existingApprovals?: FixtureApproval[] }) {
 return `
import {generateKeyPairSync} from 'node:crypto';
import {workloadResourceConfigurationHashV1} from '@agent-infra/platform-core';
import {fixtureMarker} from './fixture-sibling.mjs';
const keys=generateKeyPairSync('ed25519');
const wrapping=generateKeyPairSync('rsa',{modulusLength:3072});
export const serviceToken='synthetic-worker-service-token';
export const signing={workerId:'worker-a',issuer:'agent-platform',keyId:'probe-key',privateKey:keys.privateKey};
export const workloadInput={
 kubernetes:{mode:'kubeconfig',path:${JSON.stringify(kubeconfig)},context:'test',expectedServer:'http://127.0.0.1:2'},
 policy:{namespace:${JSON.stringify(namespace)},namespaceRef:'pilot',resourceProfileRef:'standard',storageProfileRef:'persistent',networkPolicyRef:'isolated',
 resources:{requests:{cpu:'25m',memory:'32Mi'},limits:{cpu:'100m',memory:'128Mi'}},storageSize:'64Mi',imageRepository:'registry.example.test/agent',
 workerSelector:{component:'worker'},platformApiSelector:{component:'platform-api'},routeNamespace:'routes',routeSelector:{component:'gateway'},ingressClassName:'test',routeHostSuffix:'agent.example.test',tlsSecretName:'workload-tls',platformAuthAnnotations:{'nginx.ingress.kubernetes.io/auth-url':'https://auth.example.test/verify'},
 codexSessionExecutor:{resources:{requests:{cpu:'100m',memory:'64Mi'},limits:{cpu:'500m',memory:'256Mi'}}},
 runtimeAuth:{workerId:'worker-a',grantKeyId:'probe-key',grantIssuer:'agent-platform',grantPublicKey:keys.publicKey.export({format:'pem',type:'spki'}).toString(),serviceTokenSecret:{name:'runtime-transport',key:'token'}}},
 registry:{endpoint:'https://registry.example.test',imageReferencePrefix:'registry.example.test',policy:{authorize:async()=>({status:'rejected'})}},
 admissionPolicyRef:'policy-a',registrySubjectRef:'worker-subject',
 keyring:{keys:[{keyVersion:'key-a',privateKeyPkcs8DerBase64:wrapping.privateKey.export({format:'der',type:'pkcs8'}).toString('base64')}]},
 modelCatalog:{load:async()=>{throw new Error('UNEXPECTED_CATALOG_IO')}},templateModelBindings:[]};
export const sessionSandboxReserves={schemaVersion:1,enabled:false,revision:1,namespace:${JSON.stringify(namespace)},totalBudget:{cpuMillis:1000,memoryBytes:1073741824,storageBytes:1073741824},resourceCosts:[{resourceConfigurationHash:workloadResourceConfigurationHashV1(workloadInput.policy),resources:{cpuMillis:1000,memoryBytes:1073741824,storageBytes:1073741824}}],maximumReserves:0,maximumConcurrentCreates:0,ttlMs:0,cooldownMs:0,failureBackoffMs:0,profiles:[]};
${existingApprovals === undefined ? '' : `workloadInput.policy.executorInstanceStartupApprovals=${JSON.stringify(existingApprovals)};`}
export const unrelatedExport=fixtureMarker;
`;
}
