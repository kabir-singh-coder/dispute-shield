import db from "../db.server";
import { authenticate } from "../shopify.server";

function getOrderIds(ordersToRedact) {
  if (!Array.isArray(ordersToRedact)) return [];

  return [
    ...new Set(
      ordersToRedact.flatMap((id) => {
        if (typeof id === "number" && Number.isSafeInteger(id) && id > 0) {
          return [String(id), `gid://shopify/Order/${id}`];
        }

        if (typeof id === "string" && /^\d+$/.test(id)) {
          return [id, `gid://shopify/Order/${id}`];
        }

        if (
          typeof id === "string" &&
          /^gid:\/\/shopify\/Order\/\d+$/.test(id)
        ) {
          return [id, id.slice("gid://shopify/Order/".length)];
        }

        return [];
      }),
    ),
  ];
}

export const action = async ({ request }) => {
  const { payload, shop, topic } = await authenticate.webhook(request);
  const orderIds = getOrderIds(payload?.orders_to_redact);

  if (shop && orderIds.length > 0) {
    await db.dispute.deleteMany({
      where: {
        shop,
        orderId: { in: orderIds },
      },
    });
  }

  if (shop) {
    console.log(`Acknowledged ${topic} webhook for ${shop}.`);
  }

  return new Response(null, { status: 200 });
};
