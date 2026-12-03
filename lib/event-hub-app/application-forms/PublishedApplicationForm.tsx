import { unstable_noStore as noStore } from "next/cache";
import { ApplicationForm } from "./ApplicationForm";
import { getPublishedForm } from "./server";

export default async function PublishedApplicationForm({ formId }: { formId: string }) {
  noStore();
  const form = await getPublishedForm(formId);
  if (!form) {
    return <p className="rounded-2xl bg-white p-5 text-slate-900 dark:bg-slate-900 dark:text-white">
      This form is currently unavailable.
    </p>;
  }
  return <ApplicationForm key={`${form.id}:${form.version}`} definition={form.definition} published={{ id: form.id, version: form.version }} />;
}
