"""Downloads today's Stores / PriceFull / PromoFull files of every chain with il-supermarket-scraper.

Runs on GitHub Actions. Chains whose site doesn't answer servers outside Israel simply produce no files;
build.mjs then keeps their last data instead of dropping them.

The run's log is public, and the library writes every request it makes (address, body, cookies). So everything
it prints is thrown away, and only a count per chain is shown.
"""
import os
import sys
import time

log = os.fdopen(os.dup(1), "w", encoding="utf-8")  # the real log, for our own lines
quiet = os.open(os.devnull, os.O_WRONLY)
os.dup2(quiet, 1)  # before the library loads, and inherited by its worker processes
os.dup2(quiet, 2)


def say(*parts):
    print(*parts, file=log, flush=True)


try:
    from il_supermarket_scarper import ScarpingTask, ScraperFactory
except Exception as e:
    say("the download tool could not be loaded:", type(e).__name__)
    sys.exit(1)

try:
    from il_supermarket_scarper.utils import _now
except Exception:  # older/newer layout
    _now = None

OUT = sys.argv[1] if len(sys.argv) > 1 else "dumps"
only = [s for s in os.environ.get("CHAINS", "").split(",") if s]
chains = only or ScraperFactory.all_scrapers_name()
say("chains:", ", ".join(chains))

started = time.time()
try:
    task = ScarpingTask(
        enabled_scrapers=chains,
        files_types=["STORE_FILE", "PRICE_FULL_FILE", "PROMO_FULL_FILE"],
        multiprocessing=int(os.environ.get("PROCESSES", "6")),
        output_configuration={"output_mode": "disk", "base_storage_path": OUT},
        status_configuration={"database_type": "json", "base_path": os.path.join(OUT, "status")},
        timeout_in_seconds=int(os.environ.get("TIMEOUT", str(150 * 60))),
    )
    kwargs = {"when_date": _now()} if _now else {}
    task.start(**kwargs)
    task.join()
except Exception as e:  # one broken chain must not stop the rest from being published
    say("download stopped early:", type(e).__name__)

total = 0
for name in sorted(os.listdir(OUT)) if os.path.isdir(OUT) else []:
    folder = os.path.join(OUT, name)
    if name != "status" and os.path.isdir(folder):
        n = sum(len(files) for _, _, files in os.walk(folder))
        total += n
        say(f"  {name}: {n} files")
say(f"downloaded {total} files in {int(time.time() - started)}s")
