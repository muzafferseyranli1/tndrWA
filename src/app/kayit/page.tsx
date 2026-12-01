import type { Metadata } from "next";
import SignupLanding from "@/components/SignupLanding";

export const metadata: Metadata = {
  title: "Yerinde | Üyelik ve puan",
  robots: { index: false, follow: false },
};

export default function SignupPage() {
  return <SignupLanding />;
}
