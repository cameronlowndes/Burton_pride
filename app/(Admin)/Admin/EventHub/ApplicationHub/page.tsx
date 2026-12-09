import { EVENT_HUB_PATHS } from "@/lib/event-hub-app/paths";
import type { Metadata } from "next";
import Link from "next/link";

import ApplicationsHub from "../../components/event-hub/ApplicationHub";

export const metadata: Metadata = {
  title: "Applications Hub | Burton Pride Admin",
  description:
    "Restricted Burton Pride Event Hub page for managing event applications, stalls, vendors, charities and Community Interest Companies.",

  robots: {
    index: false,
    follow: false,
    nocache: true,
  },
};

export default function ApplicationsHubPage() {
  return (
    <>
      <div className="px-4 pt-4 sm:px-6">
        <Link href={EVENT_HUB_PATHS.applicationBuilder} className="inline-flex rounded-lg border border-slate-500 px-3 py-2 text-sm font-semibold text-white hover:bg-slate-800">
          Open Application Builder
        </Link>
      </div>
      <ApplicationsHub />
    </>
  );
}