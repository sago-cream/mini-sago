import { z } from "zod";

export const t3Question = z.object({
  id: z.string(),
  header: z.string().optional(),
  question: z.string(),
  options: z
    .array(z.object({ label: z.string(), description: z.string().optional() }))
    .default([]),
});
export const t3Questions = z.array(t3Question).min(1);
export type T3Question = z.infer<typeof t3Question>;
export type T3QuestionForm = {
  requestId: string;
  questions: T3Question[];
  answers: Record<string, string>;
  submitted?: boolean;
  messageId?: string;
  cardText?: string;
};

export function questionsFromText(text: string) {
  try {
    const value = JSON.parse(text);
    return t3Questions.safeParse(Array.isArray(value) ? value : value.questions)
      .data;
  } catch {
    return undefined;
  }
}

export function questionText(questions: T3Question[]) {
  return questions
    .map((q) =>
      [
        q.question,
        ...q.options.map(
          (o) => `• ${o.label}${o.description ? ` — ${o.description}` : ""}`,
        ),
      ].join("\n"),
    )
    .join("\n\n");
}

export const questionControlId = (token: string, index: number) =>
  `t3-question:${token}:${index}`;

export function t3Card(
  text: string,
  kind: string,
  link?: string,
  form?: { token: string; value: T3QuestionForm },
) {
  const titles: Record<string, string> = {
    user_input_request: "T3 questions",
    approval_request: "T3 approval required",
    proposed_plan: "T3 proposed plan",
    error: "T3 error",
  };
  const buttons: unknown[] = [];
  if (form && !form.value.submitted) {
    // Large forms stay in T3 rather than exceeding Discord's component limits.
    if (form.value.questions.length <= 20)
      form.value.questions.forEach((q, index) =>
        buttons.push({
          type: 2,
          style: 1,
          label: `${Object.hasOwn(form.value.answers, q.id) ? "Edit" : "Answer"} ${index + 1}`,
          custom_id: questionControlId(form.token, index),
        }),
      );
  }
  if (link && /^https?:\/\//u.test(link) && link.length <= 512)
    buttons.push({ type: 2, style: 5, label: "Open in T3", url: link });
  const rows = [];
  for (let i = 0; i < buttons.length; i += 5)
    rows.push({ type: 1, components: buttons.slice(i, i + 5) });
  return {
    flags: 1 << 15,
    allowed_mentions: { parse: [] },
    components: [
      {
        type: 17,
        accent_color:
          kind === "error"
            ? 0xed4245
            : kind === "approval_request"
              ? 0xfee75c
              : 0x5865f2,
        components: [
          { type: 10, content: `### ${titles[kind] ?? "T3"}\n${text}` },
          ...(form?.value.submitted
            ? [
                {
                  type: 10,
                  content: "Answers submitted. Check T3 for delivery status.",
                },
              ]
            : []),
          ...rows,
        ],
      },
    ],
  };
}

export function questionModal(
  token: string,
  index: number,
  form: T3QuestionForm,
) {
  const q = form.questions[index]!;
  const options = q.options.length > 0 && q.options.length <= 25;
  return {
    custom_id: questionControlId(token, index),
    title: `T3 question ${index + 1}`,
    components: [
      { type: 10, content: q.question.slice(0, 3500) },
      ...(options
        ? [
            {
              type: 18,
              label: "Choose an option",
              component: {
                type: 3,
                custom_id: "choice",
                required: false,
                min_values: 0,
                max_values: 1,
                options: q.options.map((o, i) => ({
                  label: o.label.slice(0, 100),
                  value: String(i),
                  ...(form.answers[q.id] === o.label ? { default: true } : {}),
                  ...(o.description
                    ? { description: o.description.slice(0, 100) }
                    : {}),
                })),
              },
            },
          ]
        : []),
      {
        type: 18,
        label: options ? "Or write your own answer" : "Your answer",
        component: {
          type: 4,
          custom_id: "answer",
          style: 2,
          required: !options,
          max_length: 4000,
          ...(form.answers[q.id] &&
          (!options || !q.options.some((o) => o.label === form.answers[q.id]))
            ? { value: form.answers[q.id]!.slice(0, 4000) }
            : {}),
        },
      },
    ],
  };
}
