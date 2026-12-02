import * as path from "node:path";
import { runTests } from "@vscode/test-electron";

/** Runs the integration tests inside a real VS Code instance. */
async function main(): Promise<void> {
  const root = path.resolve(__dirname, "..", "..");
  const workspace = path.join(root, "out", "integration-workspace");
  require("node:fs").mkdirSync(workspace, { recursive: true });
  await runTests({
    vscodeExecutablePath: process.env.VSCODE_PATH,
    extensionDevelopmentPath: root,
    extensionTestsPath: path.join(__dirname, "suite.js"),
    launchArgs: [workspace, "--disable-extensions", "--skip-welcome", "--skip-release-notes"],
    extensionTestsEnv: { CODE_JUDGE_DRY_RUN: "1" },
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
