import { z } from "zod";

export const fieldKinds = {
  text: "Short text",
  textarea: "Long text",
  email: "Email address",
  tel: "Phone number",
  date: "Date",
  select: "Dropdown",
  checkbox: "Confirmation checkbox",
} as const;

export const maxFields = 24;
export const idSchema = z.uuid();
const fieldSchema = z.strictObject({
  id: idSchema,
  label: z.string().trim().min(1, "Give every question a label.").max(120),
  help: z.string().trim().max(300),
  type: z.enum(["text", "textarea", "email", "tel", "date", "select", "checkbox"]),
  required: z.boolean(),
  options: z.array(z.string().trim().min(1).max(100)).max(20),
}).superRefine((field, ctx) => {
  if (field.type === "select" && (field.options.length < 2 || new Set(field.options).size !== field.options.length)) {
    ctx.addIssue({ code: "custom", message: "Use at least two different options for every dropdown.", path: ["options"] });
  }
  if (field.type !== "select" && field.options.length) {
    ctx.addIssue({ code: "custom", message: "Options are only available for dropdowns.", path: ["options"] });
  }
});

export const formDefinitionSchema = z.strictObject({
  kind: z.literal("stalls_vendors").optional(),
  title: z.string().trim().min(1, "Enter a form title.").max(120),
  description: z.string().trim().max(2000),
  fields: z.array(fieldSchema).max(maxFields),
}).refine(({ kind, fields }) => !kind || fields.length === 0, {
  message: "The stalls and vendors template uses the built-in booking questions.",
  path: ["fields"],
}).refine(({ fields }) => new Set(fields.map(({ id }) => id)).size === fields.length, {
  message: "Each question must have a different ID.",
  path: ["fields"],
});

export const templateSchema = z.strictObject({
  version: z.literal(1),
  form: formDefinitionSchema,
});

export const submissionSchema = z.strictObject({
  submissionId: idSchema,
  version: z.number().int().positive().max(2147483647),
  website: z.string().max(200),
  answers: z.record(idSchema, z.union([z.string().max(3000), z.boolean()])),
});

export const bookingSourceSchema = z.strictObject({
  id: idSchema,
  version: z.number().int().positive().max(2147483647),
});

export type BookingSource = z.infer<typeof bookingSourceSchema>;

export type FormDefinition = z.infer<typeof formDefinitionSchema>;
export type FormField = z.infer<typeof fieldSchema>;
export type Answers = z.infer<typeof submissionSchema>["answers"];

export type ApplicationForm = {
  id: string;
  draft: FormDefinition;
  status: "draft" | "published" | "closed";
  revision: number;
  published_version: number;
  has_unpublished_changes: boolean;
};

export type ApplicationResponse = {
  id: string;
  form_version: number;
  form_snapshot: FormDefinition;
  answers: Answers;
  submitted_at: string;
};

export function formPath(id: string) {
  return `/BurtonPride/Applications/${id}`;
}

export function fieldLength(type: FormField["type"]) {
  return type === "textarea" ? 3000 : 254;
}

export function validateAnswers(form: FormDefinition, answers: Answers) {
  const errors: Record<string, string> = {};
  const values: Answers = {};

  for (const field of form.fields) {
    const answer = answers[field.id];
    const value = typeof answer === "string" ? answer.trim() : answer;

    if (field.type === "checkbox") {
      if (typeof value === "string" || (field.required && value !== true)) {
        errors[field.id] = "Tick this box to continue.";
      } else {
        values[field.id] = value === true;
      }
      continue;
    }

    if (typeof value === "boolean" || (field.required && !value)) {
      errors[field.id] = "Enter an answer.";
    } else if (!value) {
      continue;
    } else if (value.length > fieldLength(field.type)) {
      errors[field.id] = `Use ${fieldLength(field.type)} characters or fewer.`;
    } else if (field.type === "email" && !z.email().safeParse(value).success) {
      errors[field.id] = "Enter a valid email address.";
    } else if (field.type === "date" && !z.iso.date().safeParse(value).success) {
      errors[field.id] = "Enter a valid date.";
    } else if (field.type === "select" && !field.options.includes(value)) {
      errors[field.id] = "Choose an option from the list.";
    } else {
      values[field.id] = value;
    }
  }

  const fieldIds = new Set(form.fields.map(({ id }) => id));
  const hasUnknownAnswers = Object.keys(answers).some((id) => !fieldIds.has(id));
  return { values, errors, hasUnknownAnswers };
}
