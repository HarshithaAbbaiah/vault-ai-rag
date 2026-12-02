import { test } from "node:test";
import assert from "node:assert/strict";
import { containsEvidence, evidenceRank, isRefusal, matchesExpect, gradeAnswer } from "../eval/score.js";

test("containsEvidence ignores case and line breaks", () => {
  assert.ok(containsEvidence("Core collaboration\nhours are 10:00 a.m.", "core collaboration hours are 10:00 A.M."));
  assert.ok(!containsEvidence("Something else", "core collaboration hours"));
});

test("evidenceRank gives the 1-based rank of the first passage with the evidence, or 0", () => {
  const hits = [{ chunk: { text: "a" } }, { chunk: { text: "the answer is here" } }, { chunk: { text: "answer is here too" } }];
  assert.equal(evidenceRank(hits, "answer is here"), 2);
  assert.equal(evidenceRank(hits, "missing"), 0);
});

test("isRefusal recognises the app's not-found sentence, with any apostrophe", () => {
  assert.ok(isRefusal("I don't find that information in the internal documents."));
  assert.ok(isRefusal("I don’t find that information in the internal documents."));
  assert.ok(!isRefusal("Employees get 18 days [1]."));
});

test("matchesExpect needs one alternative from every group", () => {
  const groups = [["reporting manager", "manager"], ["department head"]];
  assert.ok(matchesExpect("Both the reporting manager and the department head [1].", groups));
  assert.ok(!matchesExpect("The department head [1].", groups));
});

test("matchesExpect matches numbers as whole numbers only", () => {
  assert.ok(matchesExpect("Up to 5 days [1].", [["5"]]));
  assert.ok(!matchesExpect("Up to 15 days [1].", [["5"]]), "5 must not match inside 15");
  assert.ok(matchesExpect("INR 6,000 per night", [["6,000", "6000"]]));
});

test("@negative matches a negation as a whole word", () => {
  assert.ok(matchesExpect("No. It must never be stored on laptops [1].", [["@negative"]]));
  assert.ok(matchesExpect("You cannot do that.", [["@negative"]]));
  assert.ok(!matchesExpect("Yes, it is notable.", [["@negative"]]), "'notable' is not a negation");
});

test("gradeAnswer: answerable questions need the facts and no refusal", () => {
  const q = { type: "fact", expect: [["18"]] };
  assert.equal(gradeAnswer(q, "Employees get 18 days [1].").correct, true);
  assert.equal(gradeAnswer(q, "Employees get 20 days [1].").correct, false);
  const r = gradeAnswer(q, "I don't find that information in the internal documents.");
  assert.equal(r.correct, false);
  assert.equal(r.falseRefusal, true);
});

test("gradeAnswer: unanswerable questions must be refused", () => {
  const q = { type: "unanswerable" };
  assert.equal(gradeAnswer(q, "I don't find that information in the internal documents.").correct, true);
  const r = gradeAnswer(q, "The CEO is Jane Doe.");
  assert.equal(r.correct, false);
  assert.equal(r.madeUp, true);
});

test("gradeAnswer: 'reject' fails answers that hedge with a wrong alternative", () => {
  // "And for international travel?" after a question about the daily allowance means USD 60,
  // not the USD 180 hotel limit; listing both doesn't show the follow-up was understood.
  const q = { type: "follow-up", expect: [["60"]], reject: [["180"]] };
  assert.equal(gradeAnswer(q, "USD 60 per day [1].").correct, true);
  assert.equal(gradeAnswer(q, "Hotels: USD 180; allowance: USD 60 [1].").correct, false);
});
