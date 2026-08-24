import { describe, expect, it } from "vitest";

import {
  getUnsupportedNodeRuntimeDiagnostic,
  SUPPORTED_NODE_RUNTIME,
  UNSUPPORTED_NODE_RUNTIME_CODE,
} from "./node-runtime.js";

describe("Node.js runtime contract", () => {
  it.each(["24.0.0", "24.14.0", "26.0.0", "26.3.0"])(
    "accepts supported Node.js version %s",
    (version) => {
      expect(getUnsupportedNodeRuntimeDiagnostic(version)).toBeNull();
    },
  );

  it.each(["23.11.1", "25.0.0", "27.0.0", "invalid", ""])(
    "returns an actionable diagnostic for unsupported Node.js version %s",
    (version) => {
      expect(getUnsupportedNodeRuntimeDiagnostic(version)).toBe(
        `${UNSUPPORTED_NODE_RUNTIME_CODE}: Openpage CLI requires ${SUPPORTED_NODE_RUNTIME}. Found Node.js ${version || "unknown"}. Install ${SUPPORTED_NODE_RUNTIME} and rerun.`,
      );
    },
  );
});
