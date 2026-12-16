export type Company = {
  id: string;
  trade_name: string;
  legal_name: string | null;
  document: string | null;
  email: string | null;
  phone: string | null;
  logo_url: string | null;
  primary_color: string;
  secondary_color: string;
  subscription_plan: string;
  status: string;
  location: string | null;
  address: string | null;
  address_cep: string | null;
  address_street: string | null;
  address_number: string | null;
  address_complement: string | null;
  address_neighborhood: string | null;
  address_city: string | null;
  address_state: string | null;
};

export type CompanySettings = {
  id: string;
  tenant_id: string;
  theme_mode: string;
  legal_footer: string | null;
  signature_image_url: string | null;
  watermark_enabled: boolean;
};

/**
 * Empresa ativa no contexto (P1.5.3.2). Só `id` e `trade_name` são garantidos:
 * o provedor Supabase entrega a `Company` completa; a API Torres ainda só tem o
 * identificador e o nome. Campo ausente = não informado, nunca um valor inventado.
 */
export type TenantCompany = Pick<Company, "id" | "trade_name"> & Partial<Company>;
