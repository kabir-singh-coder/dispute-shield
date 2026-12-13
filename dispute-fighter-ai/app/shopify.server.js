import "@shopify/shopify-app-react-router/adapters/node";
import {
  ApiVersion,
  AppDistribution,
  BillingInterval,
  shopifyApp,
} from "@shopify/shopify-app-react-router/server";
import { PrismaSessionStorage } from "@shopify/shopify-app-session-storage-prisma";
import {
  BILLING_CURRENCY_CODE,
  MONTHLY_PLAN_AMOUNT,
  PAID_PLAN,
  USAGE_CAP_AMOUNT,
  USAGE_CHARGE_AMOUNT,
} from "./billing.constants";
import prisma from "./db.server";

const shopify = shopifyApp({
  apiKey: process.env.SHOPIFY_API_KEY,
  apiSecretKey: process.env.SHOPIFY_API_SECRET || "",
  apiVersion: ApiVersion.July26,
  scopes: process.env.SCOPES?.split(","),
  appUrl: process.env.SHOPIFY_APP_URL || "",
  authPathPrefix: "/auth",
  sessionStorage: new PrismaSessionStorage(prisma),
  distribution: AppDistribution.AppStore,
  billing: {
    [PAID_PLAN]: {
      lineItems: [
        {
          amount: MONTHLY_PLAN_AMOUNT,
          currencyCode: BILLING_CURRENCY_CODE,
          interval: BillingInterval.Every30Days,
        },
        {
          amount: USAGE_CAP_AMOUNT,
          currencyCode: BILLING_CURRENCY_CODE,
          interval: BillingInterval.Usage,
          terms:
            `Up to $${USAGE_CAP_AMOUNT.toFixed(2)} ${BILLING_CURRENCY_CODE} per 30-day billing cycle, billed at $${USAGE_CHARGE_AMOUNT.toFixed(2)} per dispute processed.`,
        },
      ],
    },
  },
  future: {
    expiringOfflineAccessTokens: true,
  },
  ...(process.env.SHOP_CUSTOM_DOMAIN
    ? { customShopDomains: [process.env.SHOP_CUSTOM_DOMAIN] }
    : {}),
});

export default shopify;
export const apiVersion = ApiVersion.July26;
export const addDocumentResponseHeaders = shopify.addDocumentResponseHeaders;
export const authenticate = shopify.authenticate;
export const unauthenticated = shopify.unauthenticated;
export const login = shopify.login;
export const registerWebhooks = shopify.registerWebhooks;
export const sessionStorage = shopify.sessionStorage;
