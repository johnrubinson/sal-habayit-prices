"""Downloads today's Stores / PriceFull / PromoFull files of every chain with il-supermarket-scraper.

Runs on GitHub Actions. Chains whose site blocks servers outside Israel simply produce no files;
build.mjs then keeps their last data (up to 4 days) instead of dropping them.
"""
import os
import sys
import time

from il_supermarket_scarper import ScarpingTask, ScraperFactory

try:
    from il_supermarket_scarper.utils import _now
except Exception:  # older/newer layout
    _now = None

OUT = sys.argv[1] if len(sys.argv) > 1 else "dumps"
only = [s for s in os.environ.get("CHAINS", "").split(",") if s]
chains = only or ScraperFactory.all_scrapers_name()
print("chains:", ", ".join(chains), flush=True)

task = ScarpingTask(
    enabled_scrapers=chains,
    files_types=["STORE_FILE", "PRICE_FULL_FILE", "PROMO_FULL_FILE"],
    multiprocessing=int(os.environ.get("PROCESSES", "6")),
    output_configuration={"output_mode": "disk", "base_storage_path": OUT},
    status_configuration={"database_type": "json", "base_path": os.path.join(OUT, "status")},
    timeout_in_seconds=int(os.environ.get("TIMEOUT", str(150 * 60))),
)
started = time.time()
kwargs = {"when_date": _now()} if _now else {}
try:
    task.start(**kwargs)
    task.join()
except Exception as e:  # one broken chain must not stop the rest from being published
    print("scraper error:", e, flush=True)

count = sum(len(files) for _, _, files in os.walk(OUT))
print(f"downloaded {count} files in {int(time.time() - started)}s", flush=True)
