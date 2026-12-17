// A record moved to another board while its COPY fails (the move is a copy there and a delete here), in the REAL app (headless
// browser, fake MongoDB, synthetic data only). JARC can't know whether the copy was stored, so it must never send the delete alone (the
// record would be on neither board) nor the copy again (it would be there twice): it sends nothing again, and Review says what to check.
// The scenarios, and what every one of them must hold, are in support/interrupted-move.js.
const { interruptedMoves } = require("./support/interrupted-move");

// lost: the original is the only one. unanswered: the server stored the copy, so the record is on both boards until the person decides.
const expect = (how, by) => ({ assert, first, end, sent, places, moved }) => {
  assert.deepEqual(end.from, first.from, "the original was not deleted");
  assert.deepEqual(places, moved.map(() => (how === "lost" ? "10" : "11")));
  assert.deepEqual(sent.filter((x) => /\/records/.test(x)), [], "nothing of the move was sent again");
  assert.ok(!["saved", "live"].includes(end.status.state), `the status doesn't say everything is saved: ${JSON.stringify(end.status)}`);
  if (by === "nobody") { assert.match(end.status.text, /Couldn't confirm/); return; } // JARC never retries by itself a create that may have been stored
  assert.match(end.status.text, /Review/); assert.match(end.review, /Move to board/, "Review lists the move"); assert.match(end.review, /couldn't confirm/);
};
const scenarios = [];
for (const how of ["lost", "unanswered"]) {
  for (const by of ["nobody", "clicks"]) scenarios.push({ phase: "copy", how, lasting: "down", by, expect: expect(how, by) });
  scenarios.push({ phase: "copy", how, lasting: "moment", by: "clicks", expect: expect(how, "clicks") });
  scenarios.push({ phase: "copy", how, lasting: "down", by: "clicks", records: 2, expect: expect(how, "clicks") });
}
interruptedMoves("a move to another board whose copy fails (real app, headless browser)", scenarios);
