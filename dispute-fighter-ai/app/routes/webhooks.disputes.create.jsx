import process from "node:process";
import db from "../db.server";
import { authenticate } from "../shopify.server";

const ORDER_QUERY = `#graphql
  query DisputeOrder($id: ID!) {
    order(id: $id) {
      id
      name
      createdAt
      displayFinancialStatus
      totalPriceSet {
        shopMoney {
          amount
          currencyCode
        }
      }
      fulfillments(first: 10) {
        edges {
          node {
            status
            createdAt
            trackingInfo {
              company
              number
              url
            }
          }
        }
      }
    }
  }
`;

function toStringOrNull(value) {
  if (typeof value === "string" && value.trim()) return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

function getTrackingDetails(order) {
  const trackingInfo =
    order?.fulfillments?.edges?.flatMap(
      ({ node }) => node?.trackingInfo ?? [],
    ) ?? [];
  const trackingNumbers = [
    ...new Set(trackingInfo.map(({ number }) => number).filter(Boolean)),
  ];
  const carriers = [
    ...new Set(trackingInfo.map(({ company }) => company).filter(Boolean)),
  ];

  return {
    trackingNumber: trackingNumbers.length ? trackingNumbers.join(", ") : null,
    carrier: carriers.length ? carriers.join(", ") : null,
  };
}

async function fetchOrderDetails(admin, orderId) {
  if (!admin || !orderId) return null;

  const id = orderId.startsWith("gid://")
    ? orderId
    : `gid://shopify/Order/${orderId}`;
  const response = await admin.graphql(ORDER_QUERY, { variables: { id } });
  const result = await response.json();

  if (result.errors?.length) {
    throw new Error("Shopify Admin GraphQL returned errors.");
  }

  return result.data?.order ?? null;
}

function createFallbackEvidence(dispute, order, tracking) {
  const orderName = order?.name ?? dispute.orderId ?? "Not available";
  const trackingDetails = tracking.trackingNumber
    ? `${tracking.carrier ?? "Carrier not provided"}: ${tracking.trackingNumber}`
    : "Not available";

  return [
    "Evidence draft - review and verify before submission.",
    `Dispute ID: ${dispute.disputeId}`,
    `Order: ${orderName}`,
    `Disputed amount: ${dispute.amount} ${dispute.currency}`,
    `Reason: ${dispute.reason ?? "Not provided by Shopify"}`,
    `Dispute status: ${dispute.status}`,
    `Fulfillment tracking: ${trackingDetails}`,
    "This draft contains only available Shopify data and makes no additional factual claims.",
  ].join("\n");
}

async function generateEvidenceDraft(apiKey, dispute, order, tracking) {
  const fallback = createFallbackEvidence(dispute, order, tracking);
  if (!apiKey) return fallback;

  const facts = {
    dispute: {
      id: dispute.disputeId,
      orderId: dispute.orderId,
      amount: dispute.amount,
      currency: dispute.currency,
      reason: dispute.reason,
      status: dispute.status,
    },
    order: order
      ? {
          name: order.name,
          createdAt: order.createdAt,
          financialStatus: order.displayFinancialStatus,
          total: order.totalPriceSet?.shopMoney,
        }
      : null,
    fulfillmentTracking: tracking,
  };

  try {
    const response = await fetch(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                {
                  text: `Draft concise chargeback evidence using only the verified facts in this JSON. Do not infer, embellish, or claim anything not explicitly present. Clearly identify unavailable information rather than filling gaps. This is a draft for merchant review, not a submission.\n\n${JSON.stringify(facts)}`,
                },
              ],
            },
          ],
          generationConfig: { temperature: 0.2 },
        }),
        signal: AbortSignal.timeout(12000),
      },
    );

    if (!response.ok) {
      throw new Error(`Gemini API returned HTTP ${response.status}.`);
    }

    const result = await response.json();
    const draft = result.candidates?.[0]?.content?.parts
      ?.map((part) => part.text)
      .filter(Boolean)
      .join("\n")
      .trim();

    if (!draft) throw new Error("Gemini API returned an empty evidence draft.");
    return draft;
  } catch (error) {
    console.warn("Gemini evidence generation failed; using factual fallback.", error);
    return fallback;
  }
}

export const action = async ({ request }) => {
  const { shop, topic, payload, admin } = await authenticate.webhook(request);

  if (topic !== "DISPUTES_CREATE") {
    console.warn(`Ignoring unexpected webhook topic ${topic} for ${shop}.`);
    return new Response(null, { status: 200 });
  }

  const details = payload.dispute ?? payload;
  const disputeId = toStringOrNull(details.id);
  const amount = toStringOrNull(details.amount);
  const currency = toStringOrNull(details.currency);
  const status = toStringOrNull(details.status);

  if (!disputeId || !amount || !currency || !status) {
    console.error(`Received an incomplete DISPUTES_CREATE payload for ${shop}.`);
    return new Response("Invalid dispute payload.", { status: 400 });
  }

  const dispute = {
    disputeId,
    orderId: toStringOrNull(details.order_id),
    amount,
    currency,
    reason: toStringOrNull(details.reason),
    status,
  };

  let order = null;
  if (admin && dispute.orderId) {
    try {
      order = await fetchOrderDetails(admin, dispute.orderId);
    } catch (error) {
      console.warn(
        `Could not fetch order details for dispute ${disputeId} from ${shop}.`,
        error,
      );
    }
  }

  const tracking = getTrackingDetails(order);
  const aiEvidence = await generateEvidenceDraft(
    process.env.GEMINI_API_KEY,
    dispute,
    order,
    tracking,
  );

  await db.dispute.upsert({
    where: {
      shop_disputeId: { shop, disputeId },
    },
    update: {
      ...dispute,
      trackingNumber: tracking.trackingNumber,
      carrier: tracking.carrier,
      aiEvidence,
    },
    create: {
      shop,
      ...dispute,
      trackingNumber: tracking.trackingNumber,
      carrier: tracking.carrier,
      aiEvidence,
    },
  });

  return new Response(null, { status: 200 });
};
