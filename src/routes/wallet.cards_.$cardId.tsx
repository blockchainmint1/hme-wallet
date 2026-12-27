import { createFileRoute } from "@tanstack/react-router";
import { CardDetail } from "@/components/wallet/cards/CardDetail";

export const Route = createFileRoute("/wallet/cards_/$cardId")({
  head: () => ({ meta: [{ title: "Tap card — HME Wallet" }] }),
  component: CardPage,
});

function CardPage() {
  const { cardId } = Route.useParams();
  return <CardDetail cardId={cardId} />;
}
