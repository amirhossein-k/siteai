import type { Metadata } from "next";
import { Geist, Geist_Mono, Vazirmatn } from "next/font/google";
import "./globals.css";
import Providers from "@/app/Providers";
import { OrganizationJsonLd, WebsiteJsonLd } from "@/components/seo/json-ld-script";
import { APP_NAME, APP_DESCRIPTION, APP_URL, APP_KEYWORDS } from "@/lib/constants";
import { STOREFRONT_THEME_INIT_SCRIPT } from "@/lib/storefront-theme";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

const vazirmatn = Vazirmatn({
  variable: "--font-vazirmatn",
  subsets: ["arabic"],
  display: "swap",
});

export const metadata: Metadata = {
  title: {
    default: `${APP_NAME} (Marloo Shop) | خرید آنلاین با بهترین قیمت`,
    template: `%s | ${APP_NAME}`,
  },
  description: APP_DESCRIPTION,
  keywords: APP_KEYWORDS,

  // Session 71 — one source of truth for the public origin (the production
  // guard in constants.ts guarantees APP_URL is a valid absolute URL).
  metadataBase: new URL(APP_URL),

  alternates: {
    canonical: "/",
  },

  openGraph: {
    type: "website",
    locale: "fa_IR",
    url: APP_URL,
    siteName: APP_NAME,
    title: `${APP_NAME} (Marloo Shop) | خرید آنلاین با بهترین قیمت`,
    description: APP_DESCRIPTION,
    images: [
      {
        url: "/og-image.png",
        width: 1500,
        height: 788,
        alt: `${APP_NAME} (Marloo Shop)`,
      },
    ],
  },

  twitter: {
    card: "summary_large_image",
    title: `${APP_NAME} (Marloo Shop) | خرید آنلاین با بهترین قیمت`,
    description: APP_DESCRIPTION,
    images: ["/og-image.png"],
  },

  robots: {
    index: true,
    follow: true,
    googleBot: {
      index: true,
      follow: true,
      "max-video-preview": -1,
      "max-image-preview": "large",
      "max-snippet": -1,
    },
  },

  other: {
    "application-name": APP_NAME,
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="fa" dir="rtl" suppressHydrationWarning>
      <head>
        {/* Session 93 — storefront theme initializer. Render-blocking and
            first in <head>: the `data-sf-theme` attribute is on <html> before
            the body paints, so the selected theme (light by default) applies
            without a flash of the wrong theme. */}
        <script
          dangerouslySetInnerHTML={{ __html: STOREFRONT_THEME_INIT_SCRIPT }}
        />
        <OrganizationJsonLd />
        <WebsiteJsonLd />
      </head>
      <body
        className={`${vazirmatn.variable} ${geistSans.variable} ${geistMono.variable} font-sans antialiased`}
      >
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
