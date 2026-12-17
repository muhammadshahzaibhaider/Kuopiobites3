import { useLang } from "@/lib/i18n";
import { useShop } from "@/lib/store";
import { fmtDate } from "@/lib/format";
import { cartOptionLabel, toppingLabel } from "@/lib/v3";
import type { CartLine } from "@/lib/types";

export default function CartLineDetails({ line }: { line: CartLine }) {
  const { settings, adminItems } = useShop();
  const { t, lang } = useLang();
  const { pizza, preorder } = line;
  const item = adminItems.find(m => m.id === line.itemId);
  const topping = (label: string) => toppingLabel(settings, lang, label);
  const selected = pizza?.extras.filter(e => e.count > 0 && e.label).map(e =>
    (e.count > 1 ? e.count + "× " : "") + topping(e.label));
  return (
    <div className="mt-1 space-y-0.5 text-xs leading-relaxed [overflow-wrap:anywhere]">
      {line.variantLabel && <p className="font-bold">{line.variantLabel}</p>}
      {!!pizza?.included.length && <p>{t("pizza.included")} · {pizza.included.map(topping).join(", ")}</p>}
      {!!selected?.length && <p>{t(pizza?.builder ? "cart.selected" : "pizza.extras")} · {selected.join(", ")}</p>}
      {!!line.options.length && <p>{line.options.map(o => cartOptionLabel(item, settings, lang, o)).join(" · ")}</p>}
      {line.note && <p className="whitespace-pre-wrap">{t("pizza.note")} · {line.note}</p>}
      {preorder && <p className="font-bold">{t("pre.chip")} · {fmtDate(preorder.date)} {t("pre.at")} {preorder.time}</p>}
    </div>
  );
}
