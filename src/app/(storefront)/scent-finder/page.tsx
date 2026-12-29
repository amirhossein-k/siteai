import type { Metadata } from "next";
import { ScentFinder } from "@/components/storefront/scent-finder";

export const metadata: Metadata = {
  title: "عطر مناسب من",
  description: "با پنج پرسش کوتاه، عطرهای موجود را بر اساس سلیقه و بودجه‌تان پیدا کنید.",
};

export default function ScentFinderPage() {
  return <ScentFinder />;
}
