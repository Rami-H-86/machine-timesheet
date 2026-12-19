# Machine Timesheet: Wialon app

This app builds the machine timesheet in the layout of `TIMESHEET_TEMPLATE-_TELEMATICS_1.xlsx`, from the Wialon report template **TIMESHEET DATA** (resource **Colas Main**).

It shows, for each machine and each calendar day: working hours, idling hours, total engine hours, whether the day counts as a working day, and the location. You can export the result to Excel (XLSX) and PDF.

## Files

| File | What it is |
|---|---|
| `index.html` | The page: machine list, period, layout, preview and download buttons |
| `app.js` | All the logic. The **CONFIG** block at the top holds the settings |
| `README.md` | This guide |

The page loads the Excel and PDF libraries (ExcelJS, jsPDF, jsPDF-AutoTable) from cdn.jsdelivr.net. It loads the Wialon JS SDK from your Wialon API host.

## How the app calculates

1. Wialon opens the app with the current user's session (authHash or sid). No password or token is stored in the app.
2. For each machine you pick, the app runs **TIMESHEET DATA** for the period, with the daily grouping turned off. It runs one machine at a time, so it gets one row per engine interval, productivity interval and geofence visit. Then it clears the result in Wialon.
3. **Days** run from 00:00 to 24:00 in UTC+4 (Asia/Dubai). Every day of the period is listed, and a day with no data shows 00:00 and NO. An interval that crosses midnight is split at 00:00.
4. **Paver** = a machine that has a sensor named "productivity" (capitals don't matter).
   * Working = time when productivity is ON **and** the engine is on.
   * Idling = engine hours − working.
5. **Other machines:**
   * Working = engine hours while moving.
   * Idling = engine hours while standing.
6. **Total** = working + idling = engine hours. **Working day** = YES if total ≥ 1:00, otherwise NO.
7. **Location:**
   * The geofence where the machine logged the most engine hours that day.
   * If there is no geofence: the address where the engine first started that day, shortened (without ", Dubai, UAE").
   * If the engine didn't run: blank.
8. **Data warnings:** shown above the preview.
   * Machine has no ignition sensor
   * No messages in the period
   * Productivity ON while the engine was off
   * Productivity longer than engine hours on a day

**Known limits**
* When an interval crosses midnight, its in-motion and idling time is split between the two days in proportion to time. The total hours are split exactly.
* There is no warning for long data gaps yet.

## Output

* **FLEET SUMMARY:** a title, PERIOD FROM / PERIOD TO, and FLEET ID | WORKING DAYS - SELECTED PERIOD. The counts are COUNTIF formulas on the breakdown sheets.
* **One sheet per machine** (named after the unit): EQUIPMENT TIMESHEET BREAKDOWN, with FLEET ID, PERIOD FROM/TO, NO OF WORKING DAYS, and a table DATE | WORKING HOURS | IDLING HOURS | TOTAL HOURS | WORKING DAY | LOCATION, plus a YES count under WORKING DAY.
  * TOTAL = WORKING + IDLING.
  * WORKING DAY tests **TOTAL** hours. This fixes the sample's 31 December row, which tested working hours.
* **ALL MACHINES:** the same columns with FLEET ID first, sorted by fleet ID, then date.
* Hours are real Excel times in `[h]:mm` format. The PDF follows the same order.

## 1. Host it on GitHub Pages

1. Sign in at https://github.com and click **New repository**.
   * Name: `machine-timesheet`
   * Visibility: **Public**. Free GitHub Pages needs a public repository. The code holds no secrets.
   * Click **Create repository**.
2. On the new repository page, click **uploading an existing file**. Drag in `index.html`, `app.js` and `README.md`, then click **Commit changes**.
3. Go to **Settings → Pages**. Under **Build and deployment**, set Source to **Deploy from a branch**, Branch to **main** and folder to **/ (root)**. Click **Save**.
4. After 1–2 minutes the page shows the site address, for example `https://<your-github-name>.github.io/machine-timesheet/`. That is the app URL.

If you open that address directly, it says "No Wialon session". That's expected: open it from Wialon instead.

## 2. Register the app in CMS Manager

Labels may differ slightly between Wialon versions.

1. Open CMS Manager with your top account. Go to **Apps** (the Apps configurator), then **Create**.
2. Fill in:
   * **Name:** Machine Timesheet
   * **Description:** Daily machine timesheet (working / idling / working days)
   * **URL:** the GitHub Pages address from step 1.4
   * **Advanced URL parameters:** tick **Authorize hash** (or **Active SID**), **baseUrl** and **user**.
   * **Compatible languages:** English, or leave all.
3. Save. Then choose which accounts can use the app, for example the Colas account (in the app's properties, or the account's Apps/services settings).
4. The user then finds **Machine Timesheet** in Wialon's **Apps** menu.

**Rights the user needs**
* View the **Colas Main** resource and its report templates.
* "Query reports" on the machines.

User **Colas Main** already has these.

## 3. Use it

1. In Wialon, open **Apps → Machine Timesheet**.
2. Tick the machines, or pick a unit group. Check the period: the default is the current month.
3. Choose a layout:
   * **Both** (one sheet per machine + all machines)
   * **One sheet per machine**
   * **All machines on one sheet**
4. Click **Run timesheet**, check the preview and any warnings, then click **Download Excel** or **Download PDF**.

## 4. Update it

* Edit `app.js` or `index.html` on GitHub (open the file → pencil icon → Commit), or upload a new version the same way. Pages republishes within a minute or two.
* If the old version still shows, press Ctrl+F5 in the app.
* Settings live in the **CONFIG** block at the top of `app.js`:
  * template and resource name/ID
  * sensor name "productivity"
  * the 1:00 threshold (`WORKING_DAY_MIN`)
  * the time zone (`TZ_OFFSET_SEC`, `WIALON_TZ`)
* If you rename the template or the resource, change CONFIG to match.
* Site geofences: when you add them, add them to the **Geofences** table in TIMESHEET DATA (or select a geofence group). The app reads whatever that table includes.
