# Event Hub Application Builder

Apply [the migration](../supabase/migrations/20261203160000_event_application_forms.sql) to the Burton Pride Supabase database before using the deployed branch. The feature uses the existing server-side Supabase and Admin Portal configuration.

Open **Admin Portal → Event Hub → Application Builder**. Create forms for the active event and use the event selector to read submissions or copy templates from past events. Staff need **View Event Hub** plus an application permission. **View applications** grants read access to forms and submissions. **Manage applications** also grants editing and publishing access. The Main Admin has full access.

1. Choose **New form** and give it a title. Add questions, help text and dropdown options. Mark required questions and use **Move up** and **Move down** to set the order.
2. Use **Preview** to test the draft as an applicant. Choose **Save draft** to create it and **Publish form** to open it to applicants.
3. Open **Reuse** to copy the public link, the React embed code or the saved template JSON.
4. Open **Submissions** and expand a reference to read the answers. Each submission keeps the question wording and version used when it was sent. Applicants see a reference on screen.
5. Save draft edits while a published version is live. Choose **Publish changes** to release the edits. **Close form** stops new submissions. The link stays the same if you reopen the form. Switching the active event or locking it also pauses public access.

## Reusing a form

Use **Duplicate as draft** to create a separate form for the current event. To reuse a form in a different event, copy its saved template JSON, return to the active event or activate the target event in Event Management, then use **Import as new draft**. The copy gets its own ID, link and submissions.

To display the same live form inside another page in this Next.js project, paste the generated React code into an App Router page or other Server Component. Keep the import near the top of the file and render the component inside the page's JSX.

```tsx
import PublishedApplicationForm from "@/lib/event-hub-app/application-forms/PublishedApplicationForm";

export default function AnotherAdminPage() {
  return <PublishedApplicationForm formId="the-form-id-from-the-builder" />;
}
```

The public page and embedded component share the published version and submissions. Hosting the embed in the Admin Portal also keeps the host page's existing sign-in rules.

In Supabase, a restrictive foreign key protects events with builder forms from hard deletion. Event archiving keeps the associated forms and submissions available in storage.

## Stalls & Vendors template

Choose **Use Stalls & Vendors template** to start a draft with the full booking form. The applicant first picks a standard stall (£25), double pitch (£55), food vendor pitch (£95), registered charity pitch (£5), or Community Interest Company pitch (£5). The next dialog shows the booking sections and questions for that choice, including the relevant safety documents, registration evidence, current application terms and data-processing declaration. The fee comes from the existing booking rules.

Edit the title and introduction in the builder. The template supplies the standard booking questions and required evidence. Use **Preview** to try each choice. Preview file selection and submission do not upload files or send applications. Publish, close, duplicate, export and embed this template the same way as other builder forms. The **Submissions** tab shows bookings sent through that published builder link. Those bookings also use the existing vendor review, confirmation email and payment processes.

Apply [the booking template migration](../supabase/migrations/20261203171500_event_application_booking_template.sql) after the original builder migration and before publishing a booking template.
