// Static self-import reads the actual exported configuration, including re-exports.
import * as agentInfraActiveNetworkConfiguration from "./configuration.mjs";
import * as agentInfraDeclaredNetworkConfiguration from "./worker-network.mjs";
import { assertWorkerNetworkFields as agentInfraAssertWorkerNetworkFields } from "./worker-network-fields.mjs";
agentInfraAssertWorkerNetworkFields(agentInfraActiveNetworkConfiguration, agentInfraDeclaredNetworkConfiguration);
