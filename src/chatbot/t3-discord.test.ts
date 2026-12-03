import { expect, test } from "bun:test";
import {
  questionModal,
  questionsFromText,
  t3Card,
  type T3QuestionForm,
} from "./t3-discord";

const form = (count = 1, options = 2): T3QuestionForm => ({
  requestId: "request",
  answers: {},
  questions: Array.from({ length: count }, (_, i) => ({
    id: String(i),
    question: "Which approach?",
    options: Array.from({ length: options }, (_, i) => ({
      label: `${i}: ${"x".repeat(110)}`,
      description: "y".repeat(110),
    })),
  })),
});

test("keeps Discord menus and large forms within component limits without truncating source choices", () => {
  const value = form(20, 25);
  const modal = questionModal("token", 0, value);
  const choices = modal.components[1] as any;
  expect(choices.component.options).toHaveLength(25);
  expect(
    choices.component.options.every(
      (o: any) =>
        o.label.length <= 100 &&
        o.description.length <= 100 &&
        o.value.length <= 100,
    ),
  ).toBe(true);
  const card = t3Card(
    "Questions",
    "user_input_request",
    "https://t3.example/thread",
    { token: "token", value },
  );
  const rows = card.components[0]!.components.filter(
    (c) => c.type === 1,
  ) as any[];
  expect(rows).toHaveLength(5);
  expect(rows.every((row) => row.components.length <= 5)).toBe(true);
  const large = t3Card(
    "Questions",
    "user_input_request",
    "https://t3.example/thread",
    { token: "token", value: form(21) },
  );
  expect(JSON.stringify(large)).not.toContain("t3-question:");
  const tooManyOptions = questionModal("token", 0, form(1, 26));
  expect(tooManyOptions.components).toHaveLength(2);
  expect((tooManyOptions.components[1] as any).component).toMatchObject({
    type: 4,
    required: true,
  });
});

test("editing a selected option does not prefill a competing custom answer", () => {
  const value = form();
  value.answers["0"] = value.questions[0]!.options[0]!.label;
  const modal = questionModal("token", 0, value);
  expect((modal.components[1] as any).component.options[0].default).toBe(true);
  expect((modal.components[2] as any).component.value).toBeUndefined();
  value.answers["0"] = "My custom answer";
  expect(
    (questionModal("token", 0, value).components[2] as any).component.value,
  ).toBe("My custom answer");
});

test("recognizes array and wrapped question payloads and leaves ordinary text alone", () => {
  const questions = form().questions;
  expect(questionsFromText(JSON.stringify(questions))).toEqual(questions);
  expect(questionsFromText(JSON.stringify({ questions }))).toEqual(questions);
  expect(questionsFromText("Which link?")).toBeUndefined();
  expect(questionsFromText("null")).toBeUndefined();
  expect(questionsFromText("[]")).toBeUndefined();
});
