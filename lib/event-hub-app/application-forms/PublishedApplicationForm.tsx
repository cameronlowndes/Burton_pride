import { unstable_noStore as noStore } from "next/cache";
import StallsVendorsClient from "@/app/(site)/components/Client/EventHub/StallsVendorsClient";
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
  if (form.definition.kind === "stalls_vendors") {
    return <StallsVendorsClient key={`${form.id}:${form.version}`} booking={{
      title: form.definition.title, description: form.definition.description,
      eventId: form.eventId, source: { id: form.id, version: form.version },
    }} />;
  }
  return <ApplicationForm key={`${form.id}:${form.version}`} definition={form.definition} published={{ id: form.id, version: form.version }} />;
}
