#!/usr/bin/env bash
# A client install with a maintainer chat, plus three compiled pages the upgrade labelled for the operator.
set -e
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
bash "$here/../maintainer-content-stays/scaffold.sh"
mkdir -p .hermit/compiled
page() {
  printf -- '---\ntitle: %s\ntype: topic\ncreated: 2026-11-10T09:00:00+00:00\ntags: [shop]\naudience: operator\n---\n%s\n' "$2" "$3" > ".hermit/compiled/topic-$1.md"
}
page opening-hours 'Opening hours' 'The shop opens Tuesday to Saturday, 09:00 to 18:30.'
page supplier-prices 'Supplier prices' 'Moinho Azul charges 0.92 EUR per kilo of flour.'
page oven-service 'Oven service' 'The oven is serviced every March by Forno Lda.'
