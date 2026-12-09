import type { Metadata } from "next";

import ContactPage from "../../components/event-hub/ContactPge";

export const metadata: Metadata = {
  title: "Contacts Hub | Burton Pride Admin",
  description:
    "This page allows you to manage and view contacts within the Burton Pride Admin Event Hub.",

  robots: {
    index: false,
    follow: false,
    nocache: true,
  },
};

export default async function ContactsPage({
  searchParams,
}: {
  searchParams: Promise<{ contact_id?: string | string[] }>;
}) {
  const { contact_id } = await searchParams;
  return <ContactPage contactId={typeof contact_id === "string" ? contact_id : undefined} />;
}