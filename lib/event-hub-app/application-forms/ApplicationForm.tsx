"use client";

import { useId, useRef, useState, type FormEvent } from "react";
import { fieldLength, validateAnswers, type Answers, type FormDefinition } from "./schema";

const inputStyle = "mt-2 w-full rounded-xl border border-slate-400 bg-white px-3 py-2.5 text-slate-950 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-purple-700 dark:border-slate-500 dark:bg-slate-950 dark:text-white";

export function ApplicationForm({
  definition,
  published,
}: {
  definition: FormDefinition;
  published?: { id: string; version: number };
}) {
  const prefix = useId();
  const feedbackRef = useRef<HTMLDivElement>(null);
  const pending = useRef(false);
  const submissionId = useRef<string | null>(null);
  const [answers, setAnswers] = useState<Answers>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState("");
  const [sending, setSending] = useState(false);
  const [reference, setReference] = useState<string | null>(null);

  function updateAnswer(id: string, value: string | boolean) {
    setAnswers((current) => ({ ...current, [id]: value }));
    setErrors((current) => ({ ...current, [id]: "" }));
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current || reference) return;
    const website = String(new FormData(event.currentTarget).get("website") ?? "");
    const result = validateAnswers(definition, answers);
    setErrors(result.errors);
    setMessage("");
    if (Object.keys(result.errors).length) {
      setMessage("Check the highlighted answers and try again.");
      feedbackRef.current?.focus();
      return;
    }
    if (!published) {
      setMessage("Preview passed. Applications can be sent once the form is published.");
      feedbackRef.current?.focus();
      return;
    }

    pending.current = true;
    setSending(true);
    try {
      submissionId.current ??= crypto.randomUUID();
      const response = await fetch(`/api/event-hub/application-forms/${published.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ version: published.version, submissionId: submissionId.current, answers: result.values, website }),
      });
      const data = await response.json();
      if (!response.ok || typeof data.reference !== "string") {
        setErrors(data.fieldErrors ?? {});
        throw new Error(data.error || "Your application could not be sent. Try again.");
      }
      setReference(data.reference);
      setAnswers({});
      feedbackRef.current?.focus();
    } catch (error) {
      setMessage(error instanceof Error && !(error instanceof SyntaxError) && !(error instanceof TypeError)
        ? error.message : "Your application could not be sent. Try again.");
      feedbackRef.current?.focus();
    } finally {
      pending.current = false;
      setSending(false);
    }
  }

  return (
    <section aria-labelledby={`${prefix}-title`} className="rounded-3xl border border-slate-200 bg-white p-5 text-slate-950 shadow-sm sm:p-8 dark:border-slate-700 dark:bg-slate-900 dark:text-white">
      <h2 id={`${prefix}-title`} className="break-words text-2xl font-bold">{definition.title || "Untitled form"}</h2>
      {definition.description && <p className="mt-3 whitespace-pre-wrap break-words text-slate-700 dark:text-slate-200">{definition.description}</p>}
      <div ref={feedbackRef} tabIndex={-1} aria-live="polite" className="rounded-md focus-visible:outline-2 focus-visible:outline-purple-600">
        {reference && <div className="mt-5 rounded-xl border border-emerald-600 bg-emerald-50 p-4 text-emerald-950">
          <p className="font-bold">Application submitted</p>
          <p className="mt-1 break-all">Keep your reference for your records. <strong>{reference}</strong></p>
        </div>}
        {message && <p className="mt-4 rounded-xl border border-purple-600 bg-purple-50 p-3 text-purple-950">{message}</p>}
      </div>
      {!reference && definition.fields.length > 0 && (
        <form onSubmit={submit} noValidate className="mt-6">
          <fieldset disabled={sending} className="min-w-0 space-y-5">
            {definition.fields.map((field) => {
              const id = `${prefix}-${field.id}`;
              const label = field.label || "Untitled question";
              const value = typeof answers[field.id] === "string" ? String(answers[field.id]) : "";
              const describedBy = [field.help && `${id}-help`, errors[field.id] && `${id}-error`].filter(Boolean).join(" ");
              const common = { id, name: id, required: field.required, "aria-describedby": describedBy || undefined, "aria-invalid": Boolean(errors[field.id]) };
              return (
                <div key={field.id}>
                  <label htmlFor={id} className="block break-words font-semibold">
                    {field.type === "checkbox" && (
                      <input {...common} type="checkbox" checked={answers[field.id] === true}
                        className="mr-2 size-4 accent-purple-700" onChange={(e) => updateAnswer(field.id, e.target.checked)} />
                    )}
                    {label}{field.required && <span className="text-sm font-normal"> (required)</span>}
                  </label>
                  {field.help && <p id={`${id}-help`} className="mt-1 break-words text-sm text-slate-700 dark:text-slate-200">{field.help}</p>}
                  {field.type === "textarea" && <textarea {...common} value={value} maxLength={fieldLength(field.type)} rows={4} className={inputStyle} onChange={(e) => updateAnswer(field.id, e.target.value)} />}
                  {field.type === "select" && (
                    <select {...common} value={value} className={inputStyle} onChange={(e) => updateAnswer(field.id, e.target.value)}>
                      <option value="">Choose an option</option>
                      {[...new Set(field.options.filter(Boolean))].map((option) => <option key={option}>{option}</option>)}
                    </select>
                  )}
                  {field.type !== "checkbox" && field.type !== "select" && field.type !== "textarea" && (
                    <input {...common} type={field.type} value={value} maxLength={fieldLength(field.type)} className={inputStyle} onChange={(e) => updateAnswer(field.id, e.target.value)} />
                  )}
                  {errors[field.id] && <p id={`${id}-error`} className="mt-2 text-sm font-semibold text-red-800 dark:text-red-300">{errors[field.id]}</p>}
                </div>
              );
            })}
            <div hidden><label htmlFor={`${prefix}-website`}>Leave this blank</label><input id={`${prefix}-website`} name="website" tabIndex={-1} autoComplete="off" /></div>
            <button className="rounded-xl bg-purple-800 px-5 py-3 font-bold text-white hover:bg-purple-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-purple-700 disabled:opacity-60" type="submit">
              {sending ? "Sending…" : published ? "Send application" : "Test form"}
            </button>
          </fieldset>
        </form>
      )}
    </section>
  );
}
