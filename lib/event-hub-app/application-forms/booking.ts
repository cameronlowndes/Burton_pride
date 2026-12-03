import type { EventVendorApplication } from "@/lib/event-hub-app/event-vendors/types";
import type { FormDefinition } from "./schema";

export const bookingTemplate: FormDefinition = {
  kind: "stalls_vendors",
  title: "Stalls & Vendors",
  description: "Apply for a stall, food vendor pitch, charity pitch or Community Interest Company pitch.",
  fields: [],
};

export const bookingAnswerLabels = {
  trading_name: "Trading name",
  contact_name: "Contact name",
  contact_email: "Email address",
  contact_phone: "Telephone number",
  website: "Website",
  social_media: "Social media",
  address_line1: "Address line 1",
  address_line2: "Address line 2",
  town_city: "Town or city",
  county: "County",
  postcode: "Postcode",
  description: "About the organisation",
  products_services: "What they will sell, provide or promote",
  gazebo_width_metres: "Gazebo width in metres",
  gazebo_depth_metres: "Gazebo depth in metres",
  public_liability_insurance: "Public liability insurance",
  public_liability_expiry_date: "Insurance expiry date",
  public_liability_document_url: "Insurance document",
  food_hygiene_rating: "Food hygiene rating",
  food_registration_authority: "Registration authority",
  food_hygiene_document_url: "Food hygiene evidence",
  uses_gas: "Uses gas equipment",
  gas_safety_document_url: "Gas safety certificate",
  uses_generator: "Uses a generator",
  generator_details: "Generator details",
  electricity_required: "Electricity required",
  electricity_details: "Electricity requirements",
  charity_number: "Registered charity number",
  company_number: "C.I.C. company number",
  charity_or_cic_proof_url: "Organisation registration evidence",
  accessibility_requirements: "Accessibility requirements",
  additional_information: "Additional information",
  terms_accepted: "Application terms accepted",
  data_processing_accepted: "Data-processing declaration accepted",
} satisfies Partial<Record<keyof EventVendorApplication, string>>;

export type BookingResponse = Pick<EventVendorApplication,
  keyof typeof bookingAnswerLabels | "id" | "application_reference" | "organisation_name" | "application_type" |
  "pitch_type" | "application_status" | "payment_status" | "fee_pence" | "created_at"
> & { builder_form_version: number };

export function isBookingDocument(key: string) {
  return key.endsWith("_document_url") || key === "charity_or_cic_proof_url";
}
