import { createFileRoute } from "@tanstack/react-router";
import { CardsPage } from "@/components/wallet/cards/CardsPage";

export const Route = createFileRoute("/wallet/cards")({
  head: () => ({
    meta: [
      { title: "NFC Tap to Pay — HME Wallet" },
      { name: "description", content: "Link NFC tap-to-pay cards and manage their PIN, limits and Telegram approvals in HME Wallet." },
      { property: "og:title", content: "NFC Tap to Pay — HME Wallet" },
      { property: "og:description", content: "Link NFC tap-to-pay cards and manage their PIN, limits and Telegram approvals in HME Wallet." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: CardsPage,
});
