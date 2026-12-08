import { redirect, type LoaderFunctionArgs } from "react-router";
import { login } from "~/shopify.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const url = new URL(request.url);
  if (url.searchParams.get("shop")) {
    throw redirect(`/app?${url.searchParams.toString()}`);
  }
  return redirect("/app");
};

export const action = async ({ request }: LoaderFunctionArgs) => {
  const formData = await request.formData();
  const shop = String(formData.get("shop") || "");
  if (shop) {
    return login(request);
  }
  return redirect("/app");
};
