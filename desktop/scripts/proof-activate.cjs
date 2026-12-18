/* CI-only second-process entry point for real Windows deep-link activation. */
const { app } = require("electron");

const userData = process.env.ARS_PROOF_USER_DATA || "";
if (!userData) throw new Error("ARS_PROOF_USER_DATA is required");
app.setPath("userData", userData);
app.disableHardwareAcceleration();
require("../dist/main.js");
