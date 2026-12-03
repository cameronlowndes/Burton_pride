import type { Metadata } from "next";
import PublishedApplicationForm from "@/lib/event-hub-app/application-forms/PublishedApplicationForm";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Event application | Burton Pride",
  robots: { index: false, follow: false },
};

export default async function EventApplicationPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return (
    <main className="mx-auto w-full max-w-3xl px-4 pb-16 pt-28 sm:px-6">
      <h1 className="mb-5 text-3xl font-bold text-white">Burton Pride applications</h1>
      <PublishedApplicationForm formId={id} />
    </main>
  );
}
