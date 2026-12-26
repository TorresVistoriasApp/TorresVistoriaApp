import { useEffect } from "react";
import { useLocation } from "react-router-dom";
import { getBrandArea } from "@/config/brand-area";
import { PRODUCTS } from "@/config/app";
import { FAVICON_DIRS } from "@/shared/lib/public-images";

/**
 * Favicon e título conforme o produto da URL. O index.html já sai com a Torres Consulta; aqui os links marcados com
 * `data-brand-icon` (nome do arquivo) passam a apontar para a pasta do produto. As páginas da Consulta definem o
 * próprio título (PageSeo): só o título deixado pela Vistoria é desfeito.
 */
export function BrandAreaHead() {
  const { pathname } = useLocation();
  const area = getBrandArea(pathname);

  useEffect(() => {
    for (const link of document.querySelectorAll<HTMLLinkElement>("link[data-brand-icon]")) {
      const href = `${FAVICON_DIRS[area]}/${link.dataset.brandIcon}`;
      if (link.getAttribute("href") !== href) link.setAttribute("href", href);
    }

    if (area === "vistoria") {
      document.title = PRODUCTS.vistoria.name;
    } else if (document.title === PRODUCTS.vistoria.name) {
      document.title = PRODUCTS.consulta.name;
    }
  }, [area]);

  return null;
}
