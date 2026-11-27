// The synthetic-validation marker (Column plan 21 section 1, EM plan 53 sections 9/12). No requires: safe for CLIs and workers.
//
// The marker never establishes isolation by itself: it only matters for a workspace that is ALSO listed in
// JARC_MEMBERS_ONLY_WORKSPACE_IDS (Access.validationWorkspace), and there it only ever ADDS restrictions (no API key issuance,
// no API key use, no rename away, no board moves across it, no monday migration into it). So the comparison is deliberately
// broad (a look-alike spelling counts as marked = fails closed), and the same function decides both "is marked" and "may this
// rename keep it", so a rename can never produce a name that this function no longer recognises.
//
// Normalization, in order: NFKD (full-width forms, mathematical letters, compatibility characters; accents split off, so that
// "Z" + combining acute isn't recomposed into another letter); drop format, control and combining characters anywhere
// (zero-width spaces, BOM, soft hyphen, bidi marks, the split-off accents); upper case; map the common Greek /
// Cyrillic / small-capital look-alikes of Z S Y N T H to Latin; map every dash-like character to "-"; drop leading white space
// (any Unicode white space, NBSP included). Then: "ZZ", optional separators (white space, "-", "_", "."), "SYNTH", then a
// separator or the end. A superset of the literal "ZZ-SYNTH-" that the G4 probe's own scope guard requires, never a subset.
// The file is ASCII only: every look-alike is written as its code point, so a reviewer sees exactly what is matched.
const VALIDATION_PREFIX = "ZZ-SYNTH-";
const LOOKALIKES = new Map([
  [0x0396, "Z"], [0x1d22, "Z"], // Greek capital zeta, Latin letter small capital Z
  [0x0405, "S"], [0xa731, "S"], // Cyrillic capital dze, Latin letter small capital S
  [0x03a5, "Y"], [0x04ae, "Y"], [0x0423, "Y"], [0x028f, "Y"], // Greek upsilon, Cyrillic straight U, Cyrillic U, small capital Y
  [0x039d, "N"], [0x0274, "N"], // Greek capital nu, small capital N
  [0x03a4, "T"], [0x0422, "T"], [0x1d1b, "T"], // Greek capital tau, Cyrillic capital te, small capital T
  [0x0397, "H"], [0x041d, "H"], [0x029c, "H"], // Greek capital eta, Cyrillic capital en, small capital H
].map(([cp, latin]) => [String.fromCodePoint(cp), latin]));
// Dash punctuation (\p{Pd}: hyphen, non-breaking hyphen, en/em dash, small and full-width hyphen-minus, ...) plus minus-like
// signs: minus sign, hyphen bullet, modifier minus, heavy minus.
const DASHES = new RegExp(`[\\p{Pd}${[0x2212, 0x2043, 0x02d7, 0x2796].map((cp) => String.fromCodePoint(cp)).join("")}]`, "gu");
const normalizeMarkerName = (name) => name.normalize("NFKD").replace(/[\p{Cf}\p{Cc}\p{M}]/gu, "").toUpperCase().replace(/./gu, (ch) => LOOKALIKES.get(ch) || ch).replace(DASHES, "-").replace(/^\p{White_Space}+/u, "");
const MARKER = /^ZZ[\p{White_Space}\-_.]*SYNTH(?:[\p{White_Space}\-_.]|$)/u;
const hasValidationMarker = (name) => typeof name === "string" && MARKER.test(normalizeMarkerName(name));

module.exports = { VALIDATION_PREFIX, hasValidationMarker, normalizeMarkerName };
