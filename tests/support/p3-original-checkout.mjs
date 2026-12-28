import os from "node:os";
import { mockMeasurementCheckout } from "./p3-reviewed-scope.mjs";

// The CLI checks the operator's journal through userInfo, independently
// of the inbox under HOME. Both belong to this synthetic installer.
os.userInfo = () => ({ homedir: process.env.HOME });
mockMeasurementCheckout();
