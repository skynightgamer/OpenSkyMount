// E2E for the preflight check, the setup guide and accounts. Usage: node e2e/accounts.cjs <baseUrl> [shotDir]
// The server must be fresh (no accounts, no shared password) and reached via 127.0.0.1, because only the computer
// running OpenSkyMount may create the first admin account.
const { chromium } = require("playwright");

const base = process.argv[2] || "http://127.0.0.1:8771";
const shots = process.argv[3];
const ADMIN = { user: "root", name: "Night Owl", pw: "orion-nebula-42" };
const OP = { user: "op", pw: "vega-lyra-2026" };
const OBS = { user: "watcher", pw: "watch-only-99" };

async function login(page, u) {
  await page.getByLabel("User name").fill(u.user);
  await page.getByLabel("Password").fill(u.pw);
  await page.getByRole("button", { name: "Log in" }).click();
  await page.locator(".telemetry").waitFor({ timeout: 20000 });
}

async function logoutVia(page) {
  await page.getByRole("button", { name: "Account" }).click();
  await page.getByRole("menuitem", { name: "Log out" }).click();
  await page.getByRole("button", { name: "Log in" }).waitFor();
}

async function assertStationFits(page, station) {
  const overflow = await page.locator(".tour-main").evaluate((el) => el.scrollHeight - el.clientHeight);
  if (overflow > 4) throw new Error(`${station} scrolls by ${overflow}px on a short phone view`);
}

async function assertPhoneFooter(page) {
  const gap = await page.locator(".tour").evaluate((el) => {
    const footer = el.querySelector(".tour-foot");
    return el.getBoundingClientRect().bottom - footer.getBoundingClientRect().bottom;
  });
  if (Math.abs(gap) > 2) throw new Error(`phone layout leaves ${gap}px below the preflight footer`);
}

(async () => {
  const browser = await chromium.launch();
  const errors = [];
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  let mountSocket;
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (msg) => {
    if (msg.type() === "error" && /THREE|WebGL/.test(msg.text())) errors.push(msg.text());
  });
  page.on("websocket", (socket) => {
    if (new URL(socket.url()).pathname === "/ws") mountSocket = socket;
  });

  // 1. Every visit opens the preflight check: connect, practise E-STOP, then hand over to the setup guide.
  await page.addInitScript(() => {
    const observer = new MutationObserver(() => {
      const preflight = document.querySelector(".tour");
      if (!preflight) return;
      window.firstPreflightOpacity = getComputedStyle(preflight).opacity;
      observer.disconnect();
    });
    observer.observe(document, { childList: true, subtree: true });
  });
  await page.goto(base);
  const tour = page.getByRole("dialog", { name: "Connect your telescope" });
  await tour.waitFor();
  if (await page.evaluate(() => window.firstPreflightOpacity) !== "1") {
    throw new Error("preflight lets the workspace show through when it first appears");
  }
  if (await tour.locator(".tour-ruler").count()) throw new Error("the footer still has a progress ruler");
  await tour.getByText("Connected", { exact: true }).waitFor();
  if (shots) await page.screenshot({ path: `${shots}/preflight.png` });
  await tour.getByRole("button", { name: "Continue", exact: true }).click();
  const safety = page.getByRole("dialog", { name: "Know how to stop" });
  await safety.waitFor();
  await safety.getByRole("button", { name: "Continue", exact: true }).waitFor();
  if (await safety.getByRole("checkbox").count()) throw new Error("safety required acknowledgement boxes");
  await safety.getByRole("button", { name: "E-STOP" }).click();
  await safety.getByRole("button", { name: "Reset E-STOP" }).click(); // enabled only after Continue took control
  await safety.getByText("Practised").waitFor();
  if (shots) await page.screenshot({ path: `${shots}/preflight-safety.png` });

  // A second device can read along. Continue never takes control from the current driver.
  const phoneCtx = await browser.newContext({ viewport: { width: 375, height: 667 }, isMobile: true, hasTouch: true });
  const phone = await phoneCtx.newPage();
  phone.on("pageerror", (e) => errors.push(e.message));
  await phone.goto(base);
  const phoneTour = phone.getByRole("dialog", { name: "Connect your telescope" });
  await phoneTour.getByRole("button", { name: "Take over" }).waitFor();
  const phoneStop = await phoneTour.getByRole("button", { name: "E-STOP", exact: true }).boundingBox();
  if (phoneStop.height > 38 || phoneStop.width > 82) throw new Error("the mobile E-STOP pill is oversized");
  const cardBottom = await phoneTour.locator(".tour-panel").evaluate((el) => el.getBoundingClientRect().bottom);
  const continueTop = (await phoneTour.getByRole("button", { name: "Continue", exact: true }).boundingBox()).y;
  if (continueTop - cardBottom > 25) throw new Error("mobile Continue is separated from the Connect cards");
  await assertPhoneFooter(phone);
  await phone.setViewportSize({ width: 488, height: 916 });
  await assertPhoneFooter(phone);
  await assertStationFits(phone, "Connect in a tall narrow window");
  if (shots) await phone.screenshot({ path: `${shots}/preflight-connect-tall.png`, animations: "disabled" });
  await phone.setViewportSize({ width: 375, height: 667 });
  await phoneTour.getByRole("button", { name: "Continue", exact: true }).click();
  await phone.getByRole("heading", { name: "Know how to stop" }).waitFor();
  await assertPhoneFooter(phone);
  await assertStationFits(phone, "Safety");
  await phone.getByRole("button", { name: "Continue", exact: true }).click();
  await phone.getByText("Latitude", { exact: true }).waitFor();
  const phoneTime = await phone.locator(".tour-site-meta time").textContent();
  if (/\d{1,2}:\d{2}:\d{2}/.test(phoneTime)) throw new Error("the phone site clock shows changing seconds");
  if (shots) await phone.screenshot({ path: `${shots}/preflight-site-phone.png`, animations: "disabled" });
  await assertStationFits(phone, "Site & time");
  await phone.getByRole("button", { name: /^Step 5: Test moves/ }).click();
  await phone.getByRole("heading", { name: "Calibration moves" }).waitFor();
  await assertStationFits(phone, "Calibration direction");
  await phone.getByRole("button", { name: /^Step 7: Ready/ }).click();
  const phoneReady = phone.getByRole("dialog", { name: "Review preflight" });
  await phoneReady.getByRole("button", { name: /^Connect\s*Other operator/ }).waitFor();
  await phoneReady.getByRole("button", { name: "E-STOP", exact: true }).waitFor();
  await assertPhoneFooter(phone);
  if (shots) await phone.screenshot({ path: `${shots}/preflight-phone.png`, animations: "disabled" });
  await phoneReady.getByRole("button", { name: "Exit preflight" }).click();
  await phone.locator(".tour").waitFor({ state: "detached" });
  await phoneCtx.close();

  // It comes back on the next visit.
  await page.reload();
  const again = page.getByRole("dialog", { name: "Connect your telescope" });
  await again.getByText("Connected", { exact: true }).waitFor();
  await again.getByRole("button", { name: "Continue", exact: true }).click();
  // The 3D stage (D61): the live mount, then the zoom out to the Earth with the site pinned on it, then the range
  // stops in the sky on the test moves.
  await page.waitForFunction(() => +(document.querySelector(".tour-stage")?.dataset.renders ?? 0) > 0);
  await safety.getByRole("button", { name: "Continue", exact: true }).click();
  const site = page.getByRole("dialog", { name: "Check where and when" });
  for (const label of ["Latitude", "Longitude", "Server clock", "Sun"]) {
    await site.getByText(label, { exact: true }).waitFor();
  }
  await site.getByRole("button", { name: "Enter coordinates…" }).click();
  await site.getByLabel("Name", { exact: true }).fill("Preflight test site");
  await site.getByRole("button", { name: "Save location" }).click();
  await site.locator(".tour-panel").getByText("Preflight test site", { exact: true }).waitFor();
  if (await site.getByRole("checkbox").count()) throw new Error("site required acknowledgement");
  await page.waitForFunction(() => +(document.querySelector(".tour-tag.tt-site")?.style.opacity ?? 0) > 0.9, null, { timeout: 20000 });
  const siteTag = await page.locator(".tour-tag.tt-site").textContent();
  if (!/\d\.\d{3}° [NS] · \d+\.\d{3}° [EW]$/.test(siteTag)) throw new Error(`site tag on the globe: ${siteTag}`);
  if (shots) await page.screenshot({ path: `${shots}/preflight-globe.png` });
  await site.getByRole("button", { name: "Continue", exact: true }).click();
  const home = page.getByRole("dialog", { name: "Level the base, then home" });
  await Promise.all([
    mountSocket.waitForEvent("framereceived", { predicate: ({ payload }) => {
      const msg = JSON.parse(String(payload));
      return msg.type === "ack" && msg.ok && msg.message === "Homing";
    }, timeout: 10000 }),
    home.getByRole("button", { name: "Home mount", exact: true }).click(),
  ]);
  await home.getByRole("status").getByText("Homed", { exact: true }).waitFor();
  await home.getByRole("button", { name: "Continue", exact: true }).click();
  const moves = page.getByRole("dialog", { name: "Calibration moves" });
  await moves.getByText("Check 1 of 4", { exact: true }).waitFor();
  if (shots) await page.screenshot({ path: `${shots}/preflight-moves.png` });
  await page.setViewportSize({ width: 375, height: 667 });
  const card = moves.getByRole("region", { name: "Check both axes" });
  for (const [name, axis] of [["up (Alt +)", "Altitude"], ["right (Az +)", "Azimuth"]]) {
    const arrow = moves.getByRole("button", { name, exact: true });
    await arrow.scrollIntoViewIfNeeded();
    const height = (await card.boundingBox()).height;
    const box = await arrow.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    try {
      await card.locator(".tour-status.ok").filter({ hasText: axis }).waitFor({ timeout: 5000 });
      if (await card.getByRole("button", { name: "Stop", exact: true }).count()) throw new Error("a Stop button appeared during a held arrow");
      if (Math.abs((await card.boundingBox()).height - height) > 1) throw new Error("holding an arrow resized the calibration card");
    } finally {
      await page.mouse.up();
    }
    await page.waitForFunction(() => document.querySelector(".telemetry .mode")?.textContent?.trim() === "Idle");
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await moves.getByRole("button", { name: "Both axes moved as expected", exact: true }).click();
  await moves.getByText("Check 2 of 4", { exact: true }).waitFor();
  const eastRing = moves.locator(".tt-stop button", { hasText: "East, 30° up" });
  const southRing = moves.locator(".tt-stop button", { hasText: "South, 45° up" });
  await eastRing.click();
  await moves.getByText("Moving to East, 30° up", { exact: true }).waitFor();
  await moves.getByRole("button", { name: "Stop", exact: true }).waitFor();
  await southRing.and(moves.locator(".tt-stop button:disabled")).waitFor({ timeout: 5000 });
  await moves.getByText("1/3 reached", { exact: true }).waitFor({ timeout: 45000 });
  await moves.getByRole("button", { name: "South, 45° up", exact: true }).waitFor();
  await moves.getByRole("button", { name: "Continue", exact: true }).click();
  await moves.getByRole("heading", { name: "Follow a bright star" }).waitFor();
  await moves.getByRole("button", { name: "Back", exact: true }).click();
  await moves.getByRole("heading", { name: "Watch the cable run" }).waitFor();
  await moves.getByRole("button", { name: "Continue", exact: true }).click();
  await moves.getByRole("button", { name: "Continue", exact: true }).click();
  await moves.getByRole("heading", { name: "Check for gear slack" }).waitFor();
  await moves.getByRole("button", { name: "Continue", exact: true }).click();
  const align = page.getByRole("dialog", { name: "Align on the stars" });
  await align.getByRole("button", { name: "Start alignment" }).click();
  for (let star = 1; star <= 3; star++) {
    await align.getByText(`Star ${star} of 3`, { exact: true }).waitFor();
    const sync = align.getByRole("button", { name: "Sync centred star" });
    if (await sync.count()) throw new Error("alignment offers Sync before arrival");
    await align.getByRole("button", { name: "Slew to star" }).click();
    await sync.waitFor({ timeout: 60000 });
    await align.locator(".tour-reticle i").waitFor();
    if (star === 1) {
      await page.setViewportSize({ width: 375, height: 667 });
      await assertStationFits(page, "Alignment centring");
      if (shots) await page.screenshot({ path: `${shots}/preflight-align-phone.png`, animations: "disabled" });
      await page.setViewportSize({ width: 1440, height: 900 });
    }
    await sync.click();
  }
  await align.getByText("Alignment finished", { exact: true }).waitFor();
  await align.getByRole("button", { name: "Continue", exact: true }).click();
  const ready = page.getByRole("dialog", { name: "Clear for observing" });
  await ready.waitFor();
  await ready.getByRole("button", { name: /^Connect\s*In control/ }).waitFor();
  await ready.getByRole("button", { name: /^Test moves\s*Direction checked · 1\/3 range stops/ }).waitFor();
  await ready.getByRole("button", { name: /^Align\s*3 alignment points/ }).waitFor();
  await ready.getByRole("button", { name: "E-STOP", exact: true }).click();
  const stopped = page.getByRole("dialog", { name: "Review preflight" });
  await stopped.getByText("E-STOP is active. Open Safety to reset it.").waitFor();
  await stopped.getByRole("button", { name: /^Safety\s*E-STOP active/ }).click();
  await safety.getByRole("button", { name: "Reset E-STOP" }).click();
  await page.getByRole("button", { name: /^Step 7: Ready/ }).click();
  await ready.getByRole("switch").click(); // do not open at startup any more
  await ready.getByRole("button", { name: /Open the guided tour/ }).click();
  const guide = page.getByRole("complementary", { name: "Simulator setup guide" });
  await guide.waitFor();
  await page.locator(".tour").waitFor({ state: "detached" });
  const beforeDrag = await guide.boundingBox();
  const handle = guide.locator(".guide-handle");
  const handleBox = await handle.boundingBox();
  await page.mouse.move(handleBox.x + 30, handleBox.y + 15);
  await page.mouse.down();
  await page.mouse.move(handleBox.x - 70, handleBox.y - 45, { steps: 5 });
  await page.mouse.up();
  const afterDrag = await guide.boundingBox();
  if (afterDrag.x >= beforeDrag.x - 50 || afterDrag.y >= beforeDrag.y - 30) throw new Error("guide did not move when dragged");
  await handle.focus();
  await page.keyboard.press("ArrowRight");
  if ((await guide.boundingBox()).x <= afterDrag.x) throw new Error("guide did not move with keyboard");
  await guide.getByText("1/7 done").waitFor(); // control was taken in the preflight check: detected from the live state
  await guide.getByRole("button", { name: "Next" }).click();
  await guide.getByRole("button", { name: /^Keep / }).click();
  await guide.getByText("2/7 done").waitFor();
  await guide.getByRole("button", { name: "Next" }).click();
  await guide.getByRole("button", { name: /Compact camera/ }).click();
  await guide.getByText("3/7 done").waitFor();
  // The guide survives a reload, and the preflight check stays closed once turned off.
  await page.reload();
  await guide.getByText("Choose a payload").waitFor();
  if (await page.locator(".tour").count()) throw new Error("preflight check opened after it was turned off");
  await guide.getByRole("button", { name: "Close guide" }).click();
  // The account menu still opens it on demand.
  await page.getByRole("button", { name: "Account" }).click();
  await page.getByRole("menuitem", { name: "Preflight check" }).click();
  await page.getByRole("dialog", { name: "Connect your telescope" }).waitFor();
  await page.keyboard.press("Escape");
  await page.locator(".tour").waitFor({ state: "detached" });

  await page.getByRole("button", { name: "Night mode" }).click();
  if (!(await page.getByRole("button", { name: "Night mode" }).getAttribute("aria-pressed") === "true")) throw new Error("night mode did not turn on");
  await page.getByRole("button", { name: "Night mode" }).click();
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("tab", { name: "About" }).click();
  await page.getByRole("link", { name: "OpenSkyMount repository" }).waitFor();
  const version = await page.evaluate(() => fetch("/api/health").then((r) => r.json()).then((health) => health.version));
  if (!(await page.getByRole("tabpanel").innerText()).includes(version)) throw new Error("version missing from About");
  await page.getByRole("dialog", { name: "Settings" }).getByRole("button", { name: "Close" }).click();

  // 2. Create the first admin account from the account menu.
  await page.getByRole("button", { name: "Account" }).click();
  await page.getByRole("menuitem", { name: "Create admin account" }).click();
  await page.getByLabel("User name").fill(ADMIN.user);
  await page.getByLabel("Display name (optional)").fill(ADMIN.name);
  await page.getByLabel("Password", { exact: true }).fill(ADMIN.pw);
  await page.getByLabel("Repeat password").fill(ADMIN.pw);
  await page.getByRole("button", { name: "Create admin account and turn on sign-in" }).click();
  await page.getByRole("button", { name: "Account" }).filter({ hasText: ADMIN.name }).waitFor({ timeout: 20000 });
  await page.locator(".telemetry").waitFor();
  const authState = await page.evaluate(() => fetch("/api/auth").then((r) => r.json()));
  if (authState.mode !== "accounts" || authState.user.role !== "admin") throw new Error(`unexpected auth ${JSON.stringify(authState)}`);

  // A second browser (no login) now has to log in.
  const other = await (await browser.newContext()).newPage();
  other.on("pageerror", (e) => errors.push(e.message));
  await other.addInitScript(() => localStorage.setItem("osm-tour", "off"));
  await other.goto(base);
  await other.getByRole("button", { name: "Log in" }).waitFor();

  // 3. Admin adds an operator and an observer.
  await page.getByRole("button", { name: "Account" }).click();
  await page.getByRole("menuitem", { name: "Manage users" }).click();
  for (const [u, role] of [[OP, "Operator"], [OBS, "Observer"]]) {
    await page.getByRole("button", { name: "Add user" }).click();
    const form = page.locator(".add-user");
    await form.getByLabel("User name").fill(u.user);
    await form.getByLabel("Role").selectOption({ label: role });
    await form.getByLabel("Password").fill(u.pw);
    await form.getByRole("button", { name: "Create user" }).click();
    await page.locator(".users").getByText(`@${u.user}`).waitFor();
  }
  if (shots) await page.screenshot({ path: `${shots}/users.png` });
  await page.getByRole("button", { name: "Close" }).click();

  // 4. The observer can watch and E-STOP, but not take control.
  await other.getByLabel("User name").fill(OBS.user);
  await other.getByLabel("Password").fill(OBS.pw);
  await other.getByRole("button", { name: "Log in" }).click();
  await other.locator(".authority .badge").filter({ hasText: "observer" }).waitFor({ timeout: 20000 });
  if (await other.locator(".authority").getByRole("button", { name: "Take control" }).count()) throw new Error("observer offered Take control");
  await other.locator(".control-head").getByRole("button", { name: "E-STOP" }).click();
  await page.waitForFunction(() => /E-STOP/.test(document.querySelector(".telemetry .mode")?.textContent || ""), null, { timeout: 10000 });
  // The admin's socket was reconnected when sign-in was turned on, so control has to be taken again before Reset.
  await page.locator(".authority").getByRole("button", { name: /Take control|Take over/ }).click();
  await page.locator(".latched").getByRole("button", { name: /Reset/ }).click();
  await page.locator(".latched").waitFor({ state: "detached" });

  // 5. Deleting the observer logs that browser out at once.
  await page.getByRole("button", { name: "Account" }).click();
  await page.getByRole("menuitem", { name: "Manage users" }).click();
  page.once("dialog", (d) => d.accept());
  await page.locator(".users li").filter({ hasText: `@${OBS.user}` }).getByRole("button", { name: "Delete" }).click();
  await other.getByRole("button", { name: "Log in" }).waitFor({ timeout: 15000 });
  await page.getByRole("button", { name: "Close" }).click();

  // 6. Operator logs in and changes their password; the old one stops working.
  await login(other, OP);
  await other.getByRole("button", { name: "Account" }).click();
  await other.getByRole("menuitem", { name: "Account settings" }).click();
  await other.getByRole("tab", { name: "Password & logins" }).click();
  await other.getByLabel("Current password").fill(OP.pw);
  await other.getByLabel("New password", { exact: true }).fill("brand-new-pass-1");
  await other.getByLabel("Repeat new password").fill("brand-new-pass-1");
  await other.getByRole("button", { name: "Change password" }).click();
  await other.getByText("Password changed").waitFor();
  await other.getByRole("button", { name: "Close" }).click();
  await logoutVia(other);
  await other.getByLabel("User name").fill(OP.user);
  await other.getByLabel("Password").fill(OP.pw);
  await other.getByRole("button", { name: "Log in" }).click();
  await other.getByRole("alert").filter({ hasText: "wrong user name or password" }).waitFor();
  await login(other, { user: OP.user, pw: "brand-new-pass-1" });
  await other.locator(".authority").getByRole("button", { name: /Take control|Take over/ }).waitFor();

  // 7. Admin logs out.
  await logoutVia(page);
  if (shots) await page.screenshot({ path: `${shots}/login.png` });

  await browser.close();
  if (errors.length) {
    console.error("Browser errors:", errors);
    process.exit(1);
  }
  console.log("Accounts E2E OK");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
