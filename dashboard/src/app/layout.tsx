import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import { ThemeProvider } from "@/components/theme-provider";
import { TooltipProvider } from "@/components/ui/tooltip";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  metadataBase: new URL("https://status.atlify.com"),
  title: "Atlify Relay Status — Realtime Iroh Network Telemetry",
  description:
    "Live status, throughput, active connections, and monthly bandwidth quota for Atlify's dual-region Iroh relay cluster.",
  openGraph: {
    title: "Atlify Relay Status — Realtime Iroh Network Telemetry",
    description:
      "Live status, latency, active endpoints, and monthly bandwidth quota for Atlify's dual-region Iroh 1.7 relay cluster.",
    url: "https://status.atlify.com",
    siteName: "Atlify Relay Status",
    type: "website",
  },
  twitter: {
    card: "summary_large_image",
    title: "Atlify Relay Status — Realtime Iroh Network Telemetry",
    description:
      "Live dual-region Iroh 1.7 QUIC relay status, latency probe, and network telemetry.",
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      suppressHydrationWarning
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
    >
      <body className="min-h-full flex flex-col bg-background text-foreground">
        <ThemeProvider
          attribute="class"
          defaultTheme="system"
          enableSystem
          disableTransitionOnChange
        >
          <TooltipProvider>{children}</TooltipProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
