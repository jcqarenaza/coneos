-- «Ofrecer al final»: el producto, además de estar en el catálogo, se ofrece al terminar el pedido.
alter table public.productos add column if not exists ofrecer_al_final boolean not null default false;
-- Para revertir: alter table public.productos drop column ofrecer_al_final;
