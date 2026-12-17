// A record moved to another board whose copy was STORED and confirmed, and whose DELETE of the original then fails, in the REAL app
// (headless browser, fake MongoDB, synthetic data only). The delete may have been done (its answer lost): taking the copy back then
// would leave the record on neither board, and sending the move again would store a second copy. So JARC keeps the copy, sends nothing
// of the move again, and Review says to check both boards.
// The scenarios, and what every one of them must hold, are in support/interrupted-move.js.
const { interruptedMoves } = require("./support/interrupted-move");

// unanswered: the original is gone, so the copy is the only one and stays ("01"). lost: the original is still there, so the record is on
// both boards ("11") until the person decides; JARC says so and never calls it saved.
const expect = (how, by) => ({ assert, end, sent, places, moved }) => {
  assert.deepEqual(places, moved.map(() => (how === "unanswered" ? "01" : "11")), "the copy stays; the original is only gone when the server deleted it");
  assert.deepEqual(sent.filter((x) => /\/records/.test(x)), [], "nothing of the move was sent again: no second copy, no delete");
  assert.ok(!["saved", "live"].includes(end.status.state), `the status doesn't say everything is saved: ${JSON.stringify(end.status)}`);
  if (by === "nobody") { assert.match(end.status.text, /Couldn't confirm/); return; } // never retried by itself
  assert.match(end.status.text, /Review/); assert.match(end.review, /Move to board/, "Review lists the move"); assert.match(end.review, /Not confirmed|couldn't confirm/);
};
const scenarios = [];
for (const lasting of ["moment", "down"]) for (const records of [1, 2]) for (const how of ["unanswered", "lost"]) scenarios.push({ phase: "delete", how, lasting, by: "clicks", records, expect: expect(how, "clicks") });
for (const how of ["unanswered", "lost"]) scenarios.push({ phase: "delete", how, lasting: "down", by: "nobody", expect: expect(how, "nobody") });
interruptedMoves("a move to another board whose delete of the original fails (real app, headless browser)", scenarios);
