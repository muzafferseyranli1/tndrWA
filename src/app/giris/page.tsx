import type { Metadata } from "next";
import SignupLanding from "@/components/SignupLanding";

export const metadata: Metadata = {
  title: "Yerinde | Giriş",
  robots: { index: false, follow: false },
};

export default function EntryPage() {
  return <SignupLanding />;
}
