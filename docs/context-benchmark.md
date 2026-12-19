# Scout context benchmark

December 18, 2026 · Public pages · Chromium and Scout's quiet HTML reader

Scout sent 27,367 tokens of page and coupon evidence in the replay, down from 90,995 (69.9% less). Each comparison uses the same source capture for both paths. Counts use the OpenAI o200k_base tokenizer. These are exact counts of the compared strings. They exclude shared instructions, provider-hosted searches and fetches, other turns, image inputs and answer tokens. No paid API or checkout was used.

## Page questions

Each row compares Scout's old fenced page plus question against its new user message. The checks look for specific evidence in the page body, excluding the question. They do not measure model answer accuracy.

| Source and topic | Before | After | Facts retained |
|---|---:|---:|---:|
| [Apple returns](https://www.apple.com/shop/help/returns_refund) | 1,949 | 1,307 | 4/4 |
| [Apple shipping to Puerto Rico](https://www.apple.com/shop/help/shipping_delivery) | 2,051 | 1,238 | 3/3 |
| [Apple gift card limits](https://www.apple.com/shop/help/payments) | 3,946 | 1,282 | 3/3 |
| [Python zipfile changes](https://docs.python.org/3/library/zipfile.html) | 7,620 | 1,454 | 3/3 |
| [Python CSV header detection](https://docs.python.org/3/library/csv.html) | 6,849 | 1,450 | 4/4 |
| [Yellowstone passes](https://www.nps.gov/yell/planyourvisit/fees.htm) | 3,071 | 1,447 | 2/2 |
| [USPS insurance exclusions](https://www.usps.com/ship/priority-mail.htm) | 5,179 | 1,544 | 5/5 |
| [Amtrak room cancellations](https://www.amtrak.com/refund-and-cancellation-policy) | 3,673 | 1,355 | 4/4 |
| **Total** | **34,338** | **11,077** | **28/28** |

The initial filter dropped Apple's in-store limit and PayPal restriction. Scout now weights numerical evidence for quantity questions. Both appeared in the rerun. The sample was used for tuning, so these results do not establish accuracy on unseen questions.

## Coupon search evidence

The test used Scout's list of public coupon sources and its actual background reader. Of 54 URLs, 31 failed, 9 returned no candidates and 14 yielded candidate codes. This measures the fallback text that would go to a model. It skips provider search and does not simulate live scheduling. Candidate counts include possible false positives and expired codes. Each code is counted once per store.

| Store | Before tokens | After tokens | Candidates in old text | In new text |
|---|---:|---:|---:|---:|
| Nike | 14,623 | 4,107 | 16/25 | 25/25 |
| iHerb | 14,964 | 4,484 | 23/27 | 27/27 |
| Gymshark | 10,937 | 3,371 | 12/17 | 17/17 |
| **Total** | **40,524** | **11,962** | **51/69** | **69/69** |

## Independent offer checks

Five merchant pages were tested individually. Checked codes were read from rendered offers, independently of Scout's extraction. One code appeared on two pages, giving 46 page-code pairs and 45 distinct codes. The original fallback took the first 12,000 characters per page. The updated filter gives distinct codes room before repeated banners. The local open-page reader now collects up to 25 candidates before ranking. The existing 10-candidate store shortlist remains in place.

| Merchant page | Before tokens | After tokens | Old fallback | New fallback | Open page |
|---|---:|---:|---:|---:|---:|
| [Walgreens](https://photo.walgreens.com/store/deals) | 3,414 | 859 | 6/7 | 7/7 | 7/7 |
| [Snapfish](https://www.snapfish.com/deals) | 3,499 | 921 | 0/13 | 8/13 | 13/13 |
| [VistaPrint](https://www.vistaprint.com/offers) | 2,221 | 699 | 2/2 | 2/2 | 2/2 |
| [Shutterfly specials](https://www.shutterfly.com/deals/special-offers/) | 3,499 | 858 | 1/7 | 7/7 | 7/7 |
| [Shutterfly terms](https://www.shutterfly.com/deals/sem_promotions_details/) | 3,500 | 991 | 1/17 | 17/17 | 17/17 |
| **Total** | **16,133** | **4,328** | **10/46** | **41/46** | **46/46** |

All 10 sampled offer details were within 180 characters of the associated code in the new text, up from 4. Checks included minimum quantities, shipping, expiry and new-customer eligibility. Other fine print can still be lost.

The downloaded [Snapfish deals page](https://www.snapfish.com/deals) omitted 60STE29DEC, ARC1699DEC, CAL60DEC, MUG599DEC and PLU2199DEC. They appeared after rendering. The table measures each specific URL in isolation.

## Background merchant scan follow-up

The merchant scanner found all five additional Snapfish codes on the linked [Snapfish coupon directory](https://www.snapfish.com/snapfish-coupons). The old merchant scan returned 9 of the 13 reference codes. The first ten candidates included one of the five extra codes and another offer outside the reference set. The revised scan returned 17 candidates including all 13 references. It prioritizes coupon directories and collects up to 25 distinct candidates across the store, preserving results from pages that finish before the deadline.

The scanner used the same seven cookie-free page requests per store as its existing limit allows. The scan ran locally with no browser tabs, JavaScript execution from merchants, or model input. These results measure discovery, not codes attempted at checkout. A larger candidate pool may increase the number of attempts within Scout's existing limits.

| Rendered reference | Found through merchant links |
|---|---:|
| Walgreens | 7/7 |
| Snapfish | 13/13 |
| VistaPrint | 2/2 |
| Shutterfly specials | 7/7 |
| Shutterfly separate promotion terms | 1/17 |

The separate Shutterfly terms URL was absent from the homepage links. A promotion available only through page scripts or an unlinked URL can still be missed. Provider search and the open page scan are separate paths.

## Repeat the benchmark

Run from the project root with Playwright Chromium installed. The output files contain public page text. Keep them local. Refresh the dated offer list and fact phrases when pages change.

```sh
work=$(mktemp -d)
npm install --prefix "$work" js-tiktoken@1.0.21
node scripts/benchmark-pages.mjs "$work/pages.json"
node scripts/benchmark-coupons.mjs > "$work/coupons.json"
node scripts/benchmark-coupons.mjs --direct > "$work/direct.json"
node scripts/benchmark-coupons.mjs --background > "$work/background.json"
node scripts/benchmark-rendered.mjs "$work/direct.json"
node scripts/benchmark-tokens.mjs "$work" "$work/pages.json" "$work/coupons.json" "$work/direct.json"
```
