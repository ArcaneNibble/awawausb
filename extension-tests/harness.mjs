// Runs the *real* extension scripts (background, isolated, main) under Node,
// connected to a fake native stub which imitates how Linux handles USB devices.

import { readFileSync } from "node:fs";
import vm from "node:vm";

const load = (name) => readFileSync(new URL(`../extension/${name}`, import.meta.url), "utf-8");
const settle = () => new Promise((resolve) => setImmediate(resolve));

class FakeEvent {
    listeners = [];
    addListener(cb) { this.listeners.push(cb); }
    emit(...args) { for (let cb of this.listeners) cb(...args); }
}

// Messages are always copied and always asynchronous, just like in a browser
function make_port_pair() {
    let a = { onMessage: new FakeEvent(), onDisconnect: new FakeEvent(), sender: { url: "https://test.invalid/" } };
    let b = { onMessage: new FakeEvent(), onDisconnect: new FakeEvent() };
    const send_to = (other) => (m) => {
        m = structuredClone(m);
        setImmediate(() => other.onMessage.emit(m));
    };
    a.postMessage = send_to(b);
    b.postMessage = send_to(a);
    return [a, b];
}

// A device as seen by the kernel. `configs` maps from bConfigurationValue to an array of interfaces:
// { number, class, driver (name of kernel driver, if any), alts (number of alternate settings) }
export class FakeStub {
    log = [];
    fail_next = null;
    hold_set_config = false;
    held = [];
    opened = false;
    claimed = new Set();

    constructor(configs, active) {
        this.configs = configs;
        this.active = active;
    }

    new_device_message() {
        return {
            type: "NewDevice", sid: "1",
            bcdUSB: 0x0200, bDeviceClass: 0xef, bDeviceSubClass: 2, bDeviceProtocol: 1,
            idVendor: 0x1234, idProduct: 0x5678, bcdDevice: 0x0100,
            manufacturer: "Test", product: "Composite", serial: "1",
            current_config: this.active,
            configs: Object.entries(this.configs).map(([value, interfaces]) => ({
                bConfigurationValue: +value,
                iConfiguration: 0,
                interfaces: interfaces.flatMap((i) => Array.from({ length: i.alts ?? 1 }, (_, alt) => ({
                    bInterfaceNumber: i.number, bAlternateSetting: alt,
                    bInterfaceClass: i.class, bInterfaceSubClass: 0, bInterfaceProtocol: 0,
                    iInterface: 0, current_alt_setting: 0, endpoints: [],
                }))),
            })),
        };
    }

    handle(m) {
        this.log.push(m);
        const finish = () => {
            let error = this.fail_next ?? this.run(m);
            this.fail_next = null;
            this.port.postMessage(error
                ? { type: "RequestError", txn_id: m.txn_id, error, bytes_written: 0 }
                : { type: "RequestComplete", txn_id: m.txn_id, babble: false, data: null, bytes_written: 0 });
        };
        if (m.type === "SetConfiguration" && this.hold_set_config)
            this.held.push(finish);
        else
            finish();
    }

    // Returns an error, or nothing on success
    run(m) {
        if (m.type === "OpenDevice") { this.opened = true; return; }
        if (!this.opened) return "InvalidState";
        switch (m.type) {
            case "CloseDevice":
                this.opened = false;
                this.claimed.clear();
                return;
            case "SetConfiguration": {
                // Same as proc_setconfig() in the kernel
                let has_driver = this.configs[this.active].some((i) => i.driver);
                if (has_driver || this.claimed.size > 0) return "TransferError";
                this.active = m.value;
                return;
            }
            case "ClaimInterface": this.claimed.add(m.value); return;
            case "ReleaseInterface": this.claimed.delete(m.value); return;
            case "SetAltInterface": return;
        }
        throw new Error(`unexpected request ${m.type}`);
    }

    count(type) { return this.log.filter((m) => m.type === type).length; }
}

export async function start(stub) {
    const quiet = { log() {}, warn() {}, error() {} };

    // Background script
    let [bg_native, stub_port] = make_port_pair();
    stub.port = stub_port;
    stub_port.onMessage.addListener((m) => stub.handle(m));

    let on_connect = new FakeEvent();
    let background = vm.createContext({
        console: quiet, URLSearchParams, setTimeout,
        browser: {
            notifications: { onClicked: new FakeEvent(), onClosed: new FakeEvent() },
            browserAction: { onClicked: new FakeEvent() },
            windows: {
                onRemoved: new FakeEvent(),
                // Stands in for the user: always allow the first device
                async create({ url }) {
                    let params = new URLSearchParams(url.split("?")[1]);
                    setImmediate(() => background.browser.runtime.onMessage.emit(
                        { type: "finished", req: +params.get("req"), result: params.get("sid") },
                        { id: "awawausb@arcanenibble.com", url: "moz-extension://x/permission-page/permission.html" },
                    ));
                    return { id: 1 };
                },
            },
            runtime: { connectNative: () => bg_native, onMessage: new FakeEvent(), onConnect: on_connect },
        },
    });
    vm.runInContext(load("awawausb.js"), background);
    stub_port.postMessage(stub.new_device_message());
    await settle();
    await settle();

    // Opens a page, and returns its USBDevice
    async function open_page() {
        let [bg_port, page_port] = make_port_pair();
        let page = vm.createContext({
            console: quiet, isSecureContext: true, Event, EventTarget, DOMException,
            navigator: { userActivation: { isActive: true } },
            cloneInto: (x) => x,
            exportFunction: (f, target, { defineAs }) => { target[defineAs] = f; },
            browser: { runtime: { connect: () => page_port } },
        });
        page.window = page;
        on_connect.emit(bg_port);
        vm.runInContext(load("content.js"), page);
        vm.runInContext(load("page.js"), page);
        return await page.navigator.usb.requestDevice({ filters: [] });
    }

    return { open_page };
}

export { settle };
