const crypto = require("crypto");

// The files of the `wiki` skill as each version since 0.5.0 installed them: SHA-256 of
// the content with LF line endings. An unattended update replaces only these, so that
// it never overwrites somebody's edit. Before a release that changes a skill file, add
// its new hash (`npm test` prints it); never remove the hash of a released one.
const RELEASED_SKILL_FILES = {
  "SKILL.md": [
    "4ce487ebb7ec6a1d84511716fed7e870cd12778458603ee5512b73b544f08627", // 0.5.0
    "7f5a736e46f94ece9f2645c74eb9b4222542bd821b18939f21caad5df5207dda", // 0.5.1
    "824b59ec8f69aca283b0d393de6f0a7ffdb3a5351ca5ec8a95c56e587f003210", // 0.5.2, 0.6.0
    "ad88eb238e67e61d40b396dc0dc902a6a1afc30a42bf89381ad7a5c6933eb181", // 0.7.0
    "266e83b8d6cc39d9e513cc6bedafaaab01984d148db53d9ccba744978f1dd23f", // 0.8.0
    "a959b947fba790725464a9d2ed528281663bbf6ec85f2dc63cbbf4e7d237a149", // 0.9.0, 0.10.0
  ],
  "references/authoring.md": [
    "c30214bac2229513664324848c81048d41cbd470906b7d09674fc5707fe10270", // 0.5.0
    "79b9cb86e2d285a730d3cddc51738a7409c07a9fc5a8d064ca06420314c34181", // 0.5.1, 0.5.2
    "1b3fd3e7c6d10051a9d258e43d0bee3b8c595dfa3264329bc9b8864fcba6413f", // 0.6.0
    "8ef0037f1a206382dbeadbea7daeb2772a74a90d0625b0f9d19ed73e07127456", // 0.7.0
    "4b5eb8d2864a25c735e304b13a21ac4e0303486b887e7fa324434ed16e744790", // 0.8.0 to 0.10.0
  ],
  "references/recovery.md": [
    "573654c55a3a186bb062f9acc854564dec528817246e65df04d12c7a79f16570", // 0.5.0
    "a9722c92610494b97e840202774c8a53ceb3b75bc7ab32779bef63bfeba9fb2a", // 0.5.1 to 0.7.0
    "220a9c9e8a68171c0851f736919054e135d016b394ef70b1de4fdbbc6d957c31", // 0.8.0 to 0.10.0
  ],
  "agents/openai.yaml": [
    "d36a03781bc4a1d946cc06fbca3dbbeab7ef1ee9c9fd1a23d387a9ba880237a0", // 0.5.0 to 0.7.0
    "9989141bd85553e8e9bd92c8ae0cada9f7f7ec186e713944a067cbf183f08ec7", // 0.8.0 to 0.10.0
  ],
};

// latin1 keeps every byte, whatever the file's encoding.
function hashSkillFile(bytes) {
  return crypto.createHash("sha256").update(bytes.toString("latin1").replace(/\r\n/g, "\n"), "latin1").digest("hex");
}

module.exports = { RELEASED_SKILL_FILES, hashSkillFile };
