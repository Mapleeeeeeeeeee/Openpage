const SUPPORTED_NODE_MAJOR_VERSIONS = new Set([24, 26]);

export const SUPPORTED_NODE_RUNTIME = "Node.js 24.x or 26.x";
export const UNSUPPORTED_NODE_RUNTIME_CODE = "UNSUPPORTED_NODE_RUNTIME";

export function getUnsupportedNodeRuntimeDiagnostic(
  version: string,
): string | null {
  const major = parseNodeMajorVersion(version);
  if (major !== null && SUPPORTED_NODE_MAJOR_VERSIONS.has(major)) {
    return null;
  }

  const detectedVersion = version.length > 0 ? version : "unknown";
  return `${UNSUPPORTED_NODE_RUNTIME_CODE}: Openpage CLI requires ${SUPPORTED_NODE_RUNTIME}. Found Node.js ${detectedVersion}. Install ${SUPPORTED_NODE_RUNTIME} and rerun.`;
}

function parseNodeMajorVersion(version: string): number | null {
  const match = /^(\d+)\./u.exec(version);
  if (match === null) {
    return null;
  }

  const major = Number(match[1]);
  return Number.isSafeInteger(major) ? major : null;
}
