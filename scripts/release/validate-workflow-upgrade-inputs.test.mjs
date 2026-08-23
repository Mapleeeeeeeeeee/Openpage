import assert from "node:assert/strict";
import test from "node:test";
import { INSTALLER_ASSET } from "./distribution-contract.mjs";
import { validateWorkflowUpgradeInputs } from "./validate-workflow-upgrade-inputs.mjs";

test("workflow upgrade inputs accept only canonical candidate metadata", () => {
  assert.deepEqual(
    validateWorkflowUpgradeInputs({
      tag: "v1.2.3",
      installerAsset: INSTALLER_ASSET,
    }),
    { tag: "v1.2.3", installerAsset: INSTALLER_ASSET },
  );
  for (const [tag, installerAsset] of [
    ["v01.2.3", INSTALLER_ASSET],
    ["v0.0.0", INSTALLER_ASSET],
    ["v1.2.3", "install_page.sh"],
    ["v1.2.3", "../install-page.sh"],
  ]) {
    assert.throws(() => validateWorkflowUpgradeInputs({ tag, installerAsset }));
  }
});
