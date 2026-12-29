import { configureHlsToken } from "../../main/js/hls-token.js";

describe("HLS.js playback token", function () {
    const playlist = "https://media.example/live/streams/camera_one.m3u8?token=a%2Bb";

    for (const file of ["camera_one_123_init.mp4", "camera_one000000001.m4s", "variant.m3u8"]) {
        it("forwards the token and preserves the query for " + file, function () {
            const config = { xhrSetup(xhr) { xhr.withCredentials = true; } };
            configureHlsToken(config, playlist);
            const xhr = { open: sinon.spy() };
            config.xhrSetup(xhr, file + "?part=1");
            sinon.assert.calledOnceWithExactly(xhr.open, "GET",
                new URL(file + "?part=1&token=a%2Bb", playlist).href, true);
            assert.isTrue(xhr.withCredentials);
        });
    }

    for (const url of ["segment.m4s?token=existing", "https://other.example/init.mp4",
        "http://media.example/init.mp4", "https://media.example:8443/init.mp4"]) {
        it("leaves the request unchanged for " + url, function () {
            const setup = sinon.spy();
            const config = { xhrSetup: setup };
            configureHlsToken(config, playlist);
            const xhr = { open: sinon.spy() };
            config.xhrSetup(xhr, url);
            sinon.assert.notCalled(xhr.open);
            sinon.assert.calledOnceWithExactly(setup, xhr, url);
        });
    }

    it("keeps the original setup for public playlists", function () {
        const setup = sinon.spy();
        const config = { xhrSetup: setup };
        configureHlsToken(config, "streams/public.m3u8");
        assert.strictEqual(config.xhrSetup, setup);
    });
});
