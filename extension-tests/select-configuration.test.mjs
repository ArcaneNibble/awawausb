// Run with `node --test extension-tests/*.test.mjs`

import assert from "node:assert/strict";
import test from "node:test";
import { FakeStub, settle, start } from "./harness.mjs";

const VENDOR = 0xff;

// Laid out like a BBC micro:bit: the kernel uses some interfaces, and one is for WebUSB
const composite = () => new FakeStub({
    1: [
        { number: 0, class: 0x08, driver: "usb-storage" },
        { number: 1, class: 0x02, driver: "cdc_acm" },
        { number: 2, class: 0x0a, driver: "cdc_acm" },
        { number: 3, class: 0x03, driver: "usbhid" },
        { number: 4, class: VENDOR, alts: 2 },
    ],
}, 1);

// No kernel drivers, so the configuration really can be changed
const two_configs = () => new FakeStub({
    1: [{ number: 0, class: VENDOR, alts: 2 }],
    2: [{ number: 0, class: VENDOR }, { number: 1, class: VENDOR }],
}, 1);

const rejects_with = (promise, name) => assert.rejects(promise, (e) => e.name === name);

test("composite device: selecting the active configuration succeeds without USB traffic", async () => {
    let stub = composite();
    let dev = await (await start(stub)).open_page();
    await dev.open();

    assert.equal(await dev.selectConfiguration(1), undefined);
    assert.equal(stub.count("SetConfiguration"), 0);
    assert.equal(dev.configuration.configurationValue, 1);

    await dev.claimInterface(4);
    assert.equal(dev.configuration.interfaces[4].claimed, true);
});

test("composite device: protected interfaces are still protected", async () => {
    let dev = await (await start(composite())).open_page();
    await dev.open();
    await dev.selectConfiguration(1);
    await rejects_with(dev.claimInterface(0), "SecurityError");
    await rejects_with(dev.claimInterface(3), "SecurityError");
});

test("claimed interfaces and alternate settings survive selecting the active configuration", async () => {
    let stub = composite();
    let dev = await (await start(stub)).open_page();
    await dev.open();
    await dev.claimInterface(4);
    await dev.selectAlternateInterface(4, 1);

    await dev.selectConfiguration(1);
    let iface = dev.configuration.interfaces[4];
    assert.equal(iface.claimed, true);
    assert.equal(iface.alternate.alternateSetting, 1);

    // The background script must also agree that it's claimed
    await dev.selectAlternateInterface(4, 0);
    await dev.releaseInterface(4);
    assert.equal(stub.claimed.size, 0);
});

test("one page cannot take away another page's claimed interface", async () => {
    let browser = await start(composite());
    let dev_a = await browser.open_page();
    let dev_b = await browser.open_page();
    await dev_a.open();
    await dev_b.open();
    await dev_a.claimInterface(4);

    await dev_b.selectConfiguration(1);
    await rejects_with(dev_b.claimInterface(4), "NetworkError");
    await dev_a.selectAlternateInterface(4, 1);
});

test("selecting a different configuration is sent to the device and resets state", async () => {
    let stub = two_configs();
    let dev = await (await start(stub)).open_page();
    await dev.open();
    await dev.claimInterface(0);
    await dev.releaseInterface(0);

    await dev.selectConfiguration(2);
    assert.equal(stub.active, 2);
    assert.equal(dev.configuration.configurationValue, 2);
    assert.deepEqual(Array.from(dev.configuration.interfaces, (i) => i.claimed), [false, false]);
    await dev.claimInterface(1);
    await dev.releaseInterface(1);

    // ... and also back again
    await dev.selectConfiguration(1);
    assert.equal(stub.active, 1);
    assert.equal(stub.count("SetConfiguration"), 2);
});

test("selecting a different configuration while an interface is claimed still fails", async () => {
    let stub = two_configs();
    let dev = await (await start(stub)).open_page();
    await dev.open();
    await dev.claimInterface(0);
    await rejects_with(dev.selectConfiguration(2), "NetworkError");
    assert.equal(stub.active, 1);
    assert.equal(dev.configuration.configurationValue, 1);
    assert.equal(dev.configuration.interfaces[0].claimed, true);
});

test("before opening: InvalidStateError, but NotFoundError if it doesn't exist", async () => {
    let stub = composite();
    let dev = await (await start(stub)).open_page();
    await rejects_with(dev.selectConfiguration(1), "InvalidStateError");
    await rejects_with(dev.selectConfiguration(9), "NotFoundError");
    await dev.open();
    await rejects_with(dev.selectConfiguration(9), "NotFoundError");
    await dev.close();
    await rejects_with(dev.selectConfiguration(1), "InvalidStateError");
    assert.equal(stub.count("SetConfiguration"), 0);
});

test("genuine transfer failures are reported and don't change state", async () => {
    let stub = two_configs();
    let dev = await (await start(stub)).open_page();
    await dev.open();
    stub.fail_next = "TransferError";
    await rejects_with(dev.selectConfiguration(2), "NetworkError");
    assert.equal(dev.configuration.configurationValue, 1);

    // A failed change can leave the device unconfigured, so this must reach the device
    await dev.selectConfiguration(1);
    assert.equal(stub.count("SetConfiguration"), 2);
    // ... but now it is known to be active again
    await dev.selectConfiguration(1);
    assert.equal(stub.count("SetConfiguration"), 2);
    await dev.selectConfiguration(2);
    assert.equal(stub.active, 2);
});

test("another page changing the configuration is noticed", async () => {
    let browser = await start(two_configs());
    let dev_a = await browser.open_page();
    let dev_b = await browser.open_page();
    await dev_a.open();
    await dev_b.open();
    await dev_a.selectConfiguration(2);

    // Page B still thinks 1 is active, and has to catch up
    await dev_b.selectConfiguration(2);
    assert.equal(dev_b.configuration.configurationValue, 2);
});

test("the active configuration isn't trusted while a change is in progress", async () => {
    let stub = two_configs();
    let dev = await (await start(stub)).open_page();
    await dev.open();

    stub.hold_set_config = true;
    // The second request aborts the first one, but the device still receives both
    let to_2 = rejects_with(dev.selectConfiguration(2), "AbortError");
    let to_1 = dev.selectConfiguration(1);
    for (let i = 0; i < 5; i++) await settle();
    assert.equal(stub.held.length, 2);
    for (let finish of stub.held) finish();
    await Promise.all([to_2, to_1]);
    assert.equal(stub.active, 1);
    assert.equal(dev.configuration.configurationValue, 1);

    // The aborted request must not cause every later request to be sent
    await dev.selectConfiguration(1);
    assert.equal(stub.count("SetConfiguration"), 2);
});
