import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { ASSET_NAMES, SKILL_NAMES } from "./distribution-contract.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const pinnedAction =
  /uses:\s+[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[a-f0-9]{40}(?:\s+#.*)?$/u;

function jobSource(source, name) {
  const jobs = source.indexOf("\njobs:\n");
  assert.notEqual(jobs, -1, "workflow must define jobs");
  const body = source.slice(jobs + 7);
  const start = body.search(new RegExp(`^  ${name}:\\n`, "m"));
  assert.notEqual(start, -1, `missing job ${name}`);
  const rest = body.slice(start);
  const next = rest.slice(1).search(/^  [a-z][a-z0-9-]*:\n/m);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

function assertPinnedActions(source) {
  const uses = source.match(/^\s*- uses:\s+.+$/gmu) ?? [];
  assert.ok(uses.length > 0, "workflow must use actions");
  for (const line of uses) assert.match(line.trim(), pinnedAction);
}

function assertCheckoutDoesNotPersistCredentials(source) {
  const checkouts = source.match(/actions\/checkout@[a-f0-9]{40}/gu) ?? [];
  const disabled =
    source.match(
      /actions\/checkout@[a-f0-9]{40}[^\n]*\n\s+with:\n\s+persist-credentials: false/gu,
    ) ?? [];
  assert.ok(checkouts.length > 0, "workflow must checkout source");
  assert.equal(disabled.length, checkouts.length);
}

function assertVerifiedMetadataConsumption(job) {
  assert.equal(
    job.match(/^\s*\. release-metadata\/release\.env$/gmu)?.length,
    1,
    "each release job must source verifier-produced metadata exactly once",
  );
  assert.equal(
    job.match(/^\s*cat release-metadata\/release\.env >> "\$GITHUB_ENV"$/gmu)
      ?.length,
    1,
    "each release job must export the validated metadata without reparsing it",
  );
  assert.doesNotMatch(job, /jq\s+-e?r[^\n]*\.distribution/u);
}

function assertProjectPnpmActivation(job) {
  assert.equal(
    job.match(/run: sh scripts\/activate-pnpm\.sh/gu)?.length,
    1,
    "each pnpm job must activate the packageManager version exactly once",
  );
  assert.doesNotMatch(
    job,
    /(?:corepack\s+prepare|pnpm\/action-setup[^\n]*\n(?:.|\n){0,160}?version:)[^\n]*pnpm@?\d/iu,
  );
  const checkout = job.indexOf("actions/checkout@");
  const activation = job.indexOf("run: sh scripts/activate-pnpm.sh");
  const install = job.indexOf("pnpm install --frozen-lockfile");
  assert.ok(
    checkout >= 0 && activation > checkout && install > activation,
    "project pnpm must be activated after checkout and before dependency installation",
  );
}

export function assertCiPolicy(source) {
  assert.match(
    source,
    /^on:\n  pull_request:\n  push:\n    branches: \[main\]$/m,
  );
  assert.match(source, /^permissions:\n  contents: read$/m);
  assert.doesNotMatch(source, /contents:\s+write/);
  assert.doesNotMatch(source, /pnpm@\d/u);
  const packageJob = jobSource(source, "package");
  const qualityJob = jobSource(source, "quality");
  assertProjectPnpmActivation(qualityJob);
  assertProjectPnpmActivation(packageJob);
  assert.match(
    packageJob,
    /release:verify --assets release-assets > release-metadata\/distribution\.json/,
  );
  assert.match(packageJob, /\.distribution\.assetNames\[\]/);
  assert.match(packageJob, /done < release-metadata\/release-assets\.txt/);
  for (const asset of ASSET_NAMES)
    assert.doesNotMatch(
      packageJob,
      new RegExp(asset.replaceAll(".", "\\.")),
      `CI must consume verifier metadata instead of spelling ${asset}`,
    );
  assert.match(source, /pnpm run ci/);
  assert.match(source, /pnpm release:package/);
  assert.match(source, /pnpm release:verify/);
  assertCheckoutDoesNotPersistCredentials(source);
  assertPinnedActions(source);
}

export function assertReleasePolicy(source) {
  assert.match(source, /^on:\n  push:\n    tags:\n      - "v\*"$/m);
  assert.match(source, /^permissions:\n  contents: read$/m);
  assert.doesNotMatch(source, /pnpm@\d/u);
  assert.equal(
    source.match(/pnpm release:verify/g)?.length,
    1,
    "release workflow must invoke the verifier once to emit distribution metadata",
  );
  assert.match(
    source,
    /pnpm release:verify --assets release-assets --version "\$\{RELEASE_TAG#v\}" \\\n\s+--workflow-metadata release-metadata > release-metadata\/distribution\.json/u,
  );
  const publish = jobSource(source, "publish");
  const nonPublish = source.replace(publish, "");
  assert.doesNotMatch(nonPublish, /contents:\s+write/);
  assert.match(publish, /permissions:\n      contents: write/);
  assert.match(
    publish,
    /needs: \[verify-and-package, install-smoke, upgrade-smoke\]/,
  );
  assert.doesNotMatch(publish, /actions\/checkout|\b(?:node|pnpm)\b/);
  assert.doesNotMatch(publish, /OPENPAGE_INSTALLER_ASSET[^\n]*\s--/);
  assert.match(publish, /release already exists|already exists; refusing/);
  assert.match(publish, /-F draft=true/);
  assert.match(publish, /-F draft=false/);
  const checksum = publish.indexOf('sha256sum -c "$OPENPAGE_CHECKSUMS_ASSET"');
  const createDraft = publish.indexOf("-F draft=true");
  assert.ok(checksum >= 0 && checksum < createDraft);
  assert.match(
    publish,
    /if: \$\{\{ always\(\) && steps\.create\.outputs\.release_id != '' && steps\.publish\.outputs\.published != 'true' \}\}/,
  );
  assert.match(
    publish,
    /RELEASE_ID: \$\{\{ steps\.create\.outputs\.release_id \}\}/,
  );
  assert.match(publish, /releases\/\$RELEASE_ID" --jq \.draft/);
  assert.match(publish, /releases\/\$RELEASE_ID" --jq \.tag_name/);
  assert.match(
    publish,
    /--method DELETE "repos\/\$REPOSITORY\/releases\/\$RELEASE_ID"/,
  );
  assert.match(source, /matrix:\n        os: \[ubuntu-latest, macos-14\]/);
  const installSmoke = jobSource(source, "install-smoke");
  const verifyAndPackage = jobSource(source, "verify-and-package");
  const upgrade = jobSource(source, "upgrade-smoke");
  assertProjectPnpmActivation(verifyAndPackage);
  assertProjectPnpmActivation(upgrade);
  for (const job of [verifyAndPackage, installSmoke, upgrade, publish])
    assertVerifiedMetadataConsumption(job);
  assert.equal(
    source.match(/jq\s+-e?r[^\n]*\.distribution/gu)?.length ?? 0,
    0,
    "release jobs must not independently parse distribution metadata",
  );
  assert.match(
    installSmoke,
    /\$OPENPAGE_INSTALLER_ASSET" --uninstall[\s\\]*\n\s+--prefix .* --skills all --non-interactive/,
  );
  assert.match(installSmoke, /test ! -e "\$page" && test ! -L "\$page"/);
  for (const target of [".codex", ".claude"]) {
    for (const skill of SKILL_NAMES) {
      assert.match(
        installSmoke,
        new RegExp(
          `test ! -e "\\$work/home/${target.replace(".", "\\.")}/skills/${skill}"`,
        ),
      );
    }
  }
  assert.match(installSmoke, /config_before=.*shasum -a 256 "\$config"/);
  assert.match(installSmoke, /shasum -a 256 "\$config"[^\n]+"\$config_before"/);
  assert.match(installSmoke, /foreign_before=.*shasum -a 256 .*foreign-client/);
  assert.match(
    installSmoke,
    /shasum -a 256 "\$work\/prefix with spaces\/bin\/foreign-client"[^\n]+"\$foreign_before"/,
  );
  assert.match(source, /github-origin-harness\.mjs/);
  assert.match(upgrade, /workflow-bootstrap-upgrade-smoke\.sh/);
  assert.match(
    upgrade,
    /workflow-bootstrap-upgrade-smoke\.sh[\s\\]*\n\s+"\$PWD\/release-assets" "\$RELEASE_TAG"[^\n]*[\s\\]*\n\s+[^\n]*"\$OPENPAGE_INSTALLER_ASSET"/,
  );
  assert.match(upgrade, /actions\/download-artifact@[a-f0-9]{40}/);
  assert.match(
    upgrade,
    /--assets "\$PWD\/release-assets" --tag "\$RELEASE_TAG"/,
  );
  assert.equal(
    (
      upgrade.match(
        /sh "\$PWD\/release-assets\/\$OPENPAGE_INSTALLER_ASSET" --version "\$RELEASE_TAG"/gu,
      ) ?? []
    ).length,
    2,
  );
  assert.match(upgrade, /upgrade-prefix\/bin\/page" --version.*RELEASE_TAG#v/);
  assert.match(source, /steps\.previous\.outputs\.tag/);
  assert.match(upgrade, /node scripts\/release\/select-previous-release\.mjs/u);
  assert.match(
    upgrade,
    /--artifact "\$RUNNER_TEMP\/previous-release-selection\.json"/u,
  );
  assert.match(upgrade, /--github-output "\$GITHUB_OUTPUT"/u);
  assert.match(upgrade, /name: previous-release-selection/u);
  assert.doesNotMatch(upgrade, /node -e ['"]const fs=/u);
  assert.match(upgrade, /corrupt-assets\/\$OPENPAGE_CLI_ASSET/);
  assert.match(publish, /done < "\$OPENPAGE_ASSET_NAMES_FILE"/);
  assert.doesNotMatch(publish, /A-Za-z0-9\._-/u);
  assert.match(publish, /gh release upload[^\n]+"\$@"/);
  assert.equal(
    (publish.match(/set -- "\$@" "release-assets\/\$asset"/gu) ?? []).length,
    1,
  );
  assert.doesNotMatch(
    publish,
    /set -- "\$@" "release-assets\/(?!\$asset")[^"\n]+"/u,
  );
  for (const asset of ASSET_NAMES) {
    assert.doesNotMatch(
      source,
      new RegExp(asset.replaceAll(".", "\\.")),
      `release jobs must consume verifier metadata instead of spelling ${asset}`,
    );
  }
  assertCheckoutDoesNotPersistCredentials(source);
  assertPinnedActions(source);
}

export function assertBootstrapUpgradeScript(source) {
  const before = source.indexOf("materialize-bootstrap.mjs --prefix");
  const harness = source.indexOf("github-origin-harness.mjs");
  const candidate = source.indexOf(
    'sh "$assets/$installer_asset" --version "$tag"',
  );
  const after = source.indexOf('"$prefix/bin/page" --version)" = "${tag#v}"');
  assert.ok(before >= 0 && before < harness);
  assert.ok(harness < candidate && candidate < after);
  assert.match(source, /--assets "\$assets" --tag "\$tag"/);
  assert.match(source, /installer_asset=\$6/);
  assert.match(
    source,
    /node scripts\/release\/validate-workflow-upgrade-inputs\.mjs[\s\\]*\n\s+--tag "\$tag" --installer-asset "\$installer_asset"/u,
  );
  assert.doesNotMatch(source, /A-Za-z0-9\._-|v\[0-9\]/u);
  assert.match(source, /grep -Fx 0\.0\.0/);
  assert.match(source, /versions\/0\.0\.0\/manifest\.json/);
  assert.doesNotMatch(
    source,
    /OPENPAGE_(?:API|DOWNLOAD)_ORIGIN|origin override/i,
  );
}

test("CI runs only read-only pull request and main gates", async () => {
  assertCiPolicy(
    await readFile(path.join(root, ".github/workflows/ci.yml"), "utf8"),
  );
});

test("release publishing is tag-only and cannot bypass verification jobs", async () => {
  assertReleasePolicy(
    await readFile(path.join(root, ".github/workflows/release.yml"), "utf8"),
  );
});

test("bootstrap workflow test upgrades its materialized state through the fixed-origin harness", async () => {
  assertBootstrapUpgradeScript(
    await readFile(
      path.join(root, "scripts/release/workflow-bootstrap-upgrade-smoke.sh"),
      "utf8",
    ),
  );
});

test("policy rejects write access outside publish", async () => {
  const source = await readFile(
    path.join(root, ".github/workflows/release.yml"),
    "utf8",
  );
  const mutation = source.replace(
    "  verify-and-package:\n",
    "  verify-and-package:\n    permissions:\n      contents: write\n",
  );
  assert.throws(() => assertReleasePolicy(mutation));
});

test("policy rejects publish when an install gate is removed", async () => {
  const source = await readFile(
    path.join(root, ".github/workflows/release.yml"),
    "utf8",
  );
  const mutation = source.replace(
    "needs: [verify-and-package, install-smoke, upgrade-smoke]",
    "needs: [verify-and-package]",
  );
  assert.throws(() => assertReleasePolicy(mutation));
});

test("policy rejects an extra uploaded release asset", async () => {
  const source = await readFile(
    path.join(root, ".github/workflows/release.yml"),
    "utf8",
  );
  const marker = '            set -- "$@" "release-assets/$asset"\n';
  assert.match(source, new RegExp(marker.replaceAll("$", "\\$")));
  const mutation = source.replace(
    marker,
    `${marker}            set -- "$@" "release-assets/extra.tar.gz"\n`,
  );
  assert.throws(() => assertReleasePolicy(mutation));
});

test("policy rejects a floating macOS runner or incomplete candidate uninstall smoke", async () => {
  const source = await readFile(
    path.join(root, ".github/workflows/release.yml"),
    "utf8",
  );
  for (const [required, replacement] of [
    ["macos-14", "macos-latest"],
    ["--uninstall", "--help"],
    ['test ! -e "$page" && test ! -L "$page"', 'test -n "$page"'],
    [
      'test ! -e "$work/home/.codex/skills/openpage-publish"',
      'test -n "$work/home/.codex/skills/openpage-publish"',
    ],
    ["config_before=$(shasum", "config_before=$(printf"],
    ["foreign_before=$(shasum", "foreign_before=$(printf"],
  ]) {
    assert.notEqual(
      source.indexOf(required),
      -1,
      `missing fixture: ${required}`,
    );
    assert.throws(() =>
      assertReleasePolicy(source.replace(required, replacement)),
    );
  }
});

test("policy rejects persisted checkout credentials", async () => {
  const source = await readFile(
    path.join(root, ".github/workflows/release.yml"),
    "utf8",
  );
  assert.throws(() =>
    assertReleasePolicy(
      source.replace("persist-credentials: false", "persist-credentials: true"),
    ),
  );
  const ci = await readFile(
    path.join(root, ".github/workflows/ci.yml"),
    "utf8",
  );
  assert.throws(() =>
    assertCiPolicy(
      ci.replace("persist-credentials: false", "persist-credentials: true"),
    ),
  );
});

test("policy rejects a hardcoded or missing pnpm activation", async () => {
  const release = await readFile(
    path.join(root, ".github/workflows/release.yml"),
    "utf8",
  );
  assert.throws(() =>
    assertReleasePolicy(
      release.replace(
        "run: sh scripts/activate-pnpm.sh",
        "run: corepack prepare pnpm@11.19.0 --activate",
      ),
    ),
  );

  const ci = await readFile(
    path.join(root, ".github/workflows/ci.yml"),
    "utf8",
  );
  assert.throws(() =>
    assertCiPolicy(
      ci.replace("run: sh scripts/activate-pnpm.sh", "run: pnpm --version"),
    ),
  );
});

test("policy rejects publishing before checksum verification", async () => {
  const source = await readFile(
    path.join(root, ".github/workflows/release.yml"),
    "utf8",
  );
  assert.throws(() =>
    assertReleasePolicy(
      source.replace(
        'sha256sum -c "$OPENPAGE_CHECKSUMS_ASSET"',
        "printf 'unchecked\\n'",
      ),
    ),
  );
});

test("policy rejects a bootstrap smoke that does not feed the exact candidate upgrade", async () => {
  const source = await readFile(
    path.join(root, ".github/workflows/release.yml"),
    "utf8",
  );
  const marker =
    'sh "$PWD/release-assets/$OPENPAGE_INSTALLER_ASSET" --version "$RELEASE_TAG"';
  const offset = source.lastIndexOf(marker);
  assert.notEqual(offset, -1);
  const mutation = `${source.slice(0, offset)}sh install-page.sh --version "$RELEASE_TAG"${source.slice(offset + marker.length)}`;
  assert.throws(() => assertReleasePolicy(mutation));
  assert.throws(() =>
    assertReleasePolicy(
      source.replace(
        "bash scripts/release/workflow-bootstrap-upgrade-smoke.sh",
        "node scripts/release/materialize-bootstrap.mjs --prefix",
      ),
    ),
  );
  const script = await readFile(
    path.join(root, "scripts/release/workflow-bootstrap-upgrade-smoke.sh"),
    "utf8",
  );
  assert.throws(() =>
    assertBootstrapUpgradeScript(
      script.replace("github-origin-harness.mjs", "unverified-server.mjs"),
    ),
  );
  assert.throws(() =>
    assertBootstrapUpgradeScript(
      script.replace(
        "node scripts/release/validate-workflow-upgrade-inputs.mjs",
        "printf unchecked",
      ),
    ),
  );
});

test("policy rejects duplicated metadata loading and hardcoded release asset names", async () => {
  const source = await readFile(
    path.join(root, ".github/workflows/release.yml"),
    "utf8",
  );
  const lookup = ". release-metadata/release.env";
  assert.notEqual(source.indexOf(lookup), -1);
  assert.throws(() =>
    assertReleasePolicy(
      source.replace(lookup, `${lookup}\n          ${lookup}`),
    ),
  );
  assert.throws(() =>
    assertReleasePolicy(
      source.replace(lookup, `${lookup}; printf 'OPENPAGE_CLI_ASSET=evil\\n'`),
    ),
  );
  assert.throws(() =>
    assertReleasePolicy(
      source.replace(
        '"release-assets/$OPENPAGE_INSTALLER_ASSET"',
        '"release-assets/install-page.sh"',
      ),
    ),
  );
  assert.throws(() =>
    assertReleasePolicy(
      source.replace(
        '"$RUNNER_TEMP/upgrade-home" "$OPENPAGE_INSTALLER_ASSET"',
        '"$RUNNER_TEMP/upgrade-home"',
      ),
    ),
  );
});

test("policy rejects cleanup that is not always-run and ID-scoped", async () => {
  const source = await readFile(
    path.join(root, ".github/workflows/release.yml"),
    "utf8",
  );
  assert.throws(() =>
    assertReleasePolicy(
      source.replace("if: ${{ always() &&", "if: ${{ success() &&"),
    ),
  );
  assert.throws(() =>
    assertReleasePolicy(
      source.replace(
        'gh api --method DELETE "repos/$REPOSITORY/releases/$RELEASE_ID"',
        'gh release delete "$RELEASE_TAG" --yes',
      ),
    ),
  );
});
