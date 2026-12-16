import type { Metadata } from "next";
import { Manrope } from "next/font/google";
import { Toaster } from "@/components/crm/forms";
import { getViewer } from "@/crm/auth/dal";

// The portal's typeface, self-hosted by next/font at build time (no request to Google at runtime).
// Scoped to the portal: the public site keeps Inter.
// Variable font (200–800), so body text can sit at 450 for presence at small sizes.
const manrope = Manrope({ variable: "--font-manrope", subsets: ["latin"], display: "swap" });

export const metadata: Metadata = {
  title: { default: "Employee Portal", template: "%s · MIDIS Employee Portal" },
  robots: { index: false, follow: false, nocache: true },
};

/**
 * Root of the employee portal. Applies the portal theme (light / dark /
 * system, saved per user) and the toast layer. Deliberately none of the
 * public site's chrome or analytics.
 */
export default async function CrmLayout({ children }: LayoutProps<"/crm">) {
  const viewer = await getViewer();
  return (
    <div className={`crm ${manrope.variable} flex min-h-dvh flex-1 flex-col`} data-theme={viewer?.theme ?? "system"} id="crm-root">
      {children}
      <Toaster />
    </div>
  );
}
