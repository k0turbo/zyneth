import {DefaultSandbox,defineSandbox} from "eve/sandbox";

// No authored tool needs a sandbox. Deny opening one even if a future framework path requests it.
export const environment=DefaultSandbox.environment();
export default defineSandbox(()=>{throw new Error("Sandbox access is disabled for the Zyneth thesis agent");});
