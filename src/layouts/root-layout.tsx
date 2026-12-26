import { Outlet } from "react-router-dom";
import { BrandAreaHead } from "@/shared/components/brand-area-head";
import { AppProviders } from "@/providers/app-providers";

export function RootLayout() {
  return (
    <AppProviders>
      <BrandAreaHead />
      <Outlet />
    </AppProviders>
  );
}
