"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { calculateProgress } = require("../github");

test("reports step-based progress but reserves 100 percent for success", () => {
  const steps = [
    { status: "completed", conclusion: "success" },
    { status: "in_progress", conclusion: null },
    { status: "queued", conclusion: null },
  ];
  assert.deepEqual(calculateProgress(null, steps), {
    progress: 33,
    completedSteps: 1,
    totalSteps: 3,
  });
  assert.deepEqual(calculateProgress("success", steps), {
    progress: 100,
    completedSteps: 1,
    totalSteps: 3,
  });
});

test("returns zero progress before GitHub reports any steps", () => {
  assert.deepEqual(calculateProgress(null, []), {
    progress: 0,
    completedSteps: 0,
    totalSteps: 0,
  });
});
