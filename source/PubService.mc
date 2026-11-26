import Toybox.Application.Storage;
import Toybox.Communications;
import Toybox.Lang;
import Toybox.System;
import Toybox.Timer;
import Toybox.Time;

class PubService {
    static const RESULT_OK = 0;
    static const RESULT_NO_PUBS = 404;
    static const RESULT_INVALID_RESPONSE = -10000;

    private static const API_URL = "https://pub-compass-server.dutche0077.workers.dev/api/pubs";

    private var _lastRequestKey as String = "";
    private var _requestUrl as String = "";
    private var _done as Method?;
    private var _retryTimer as Timer.Timer;
    private var _busy as Boolean = false;
    private var _phoneRetryCount as Number = 0;
    private var _waitingForPhone as Boolean = false;
    private var _errorRetryCount as Number = 0;

    public function initialize() {
        _retryTimer = new Timer.Timer();
    }

    public function loadCache() as Array<PubRecord> {
        var pubs = [];
        var savedCountValue = Storage.getValue("pubCount");
        if (savedCountValue == null) {
            return pubs;
        }
        var savedCount = savedCountValue as Number;
        if (savedCount < 1) {
            return pubs;
        }

        for (var recordIndex = 0; recordIndex < savedCount && recordIndex < 10; recordIndex++) {
            var prefix = "pub" + recordIndex.toString();
            var lat = Storage.getValue(prefix + "Lat");
            var lon = Storage.getValue(prefix + "Lon");
            if (lat == null || lon == null) {
                continue;
            }
            var name = Storage.getValue(prefix + "Name") as String?;
            var hours = Storage.getValue(prefix + "Hours") as String?;
            pubs.add(new PubRecord(name, lat as Float, lon as Float, hours));
        }
        return pubs;
    }

    public function loadFetchOrigin() as Array<Float>? {
        var latitude = Storage.getValue("fetchLat");
        var longitude = Storage.getValue("fetchLon");
        if (latitude == null || longitude == null) {
            return null;
        }
        return [latitude as Float, longitude as Float];
    }

    public function saveCache(pubs as Array<PubRecord>, latitude as Float, longitude as Float) as Void {
        var savedCount = pubs.size();
        if (savedCount > 10) {
            savedCount = 10;
        }
        for (var pubIndex = 0; pubIndex < savedCount; pubIndex++) {
            var pub = pubs[pubIndex];
            var prefix = "pub" + pubIndex.toString();
            Storage.setValue(prefix + "Name", pub.getRawName());
            Storage.setValue(prefix + "Lat", pub.getLatitude());
            Storage.setValue(prefix + "Lon", pub.getLongitude());
            Storage.setValue(prefix + "Hours", pub.getOpeningHours());
        }
        Storage.setValue("pubCount", savedCount);
        Storage.setValue("fetchLat", latitude);
        Storage.setValue("fetchLon", longitude);
        Storage.setValue("fetchTime", Time.now().value());
    }

    public function fetch(latitude as Float, longitude as Float, callback as Method) as Void {
        if (_busy) {
            return;
        }
        _phoneRetryCount = 0;
        _waitingForPhone = false;
        _errorRetryCount = 0;
        _done = callback;
        _busy = true;
        _lastRequestKey = "nearby pubs";
        _requestUrl = API_URL + "?lat=" + latitude.toString() + "&lon=" + longitude.toString();
        requestUrl(_requestUrl);
    }

    public function cancel() as Void {
        _retryTimer.stop();
        _busy = false;
        _waitingForPhone = false;
        _done = null;
    }

    public function isWaitingForPhone() as Boolean {
        return _waitingForPhone;
    }

    public function getLastRequestKey() as String {
        return _lastRequestKey;
    }

    public static function getErrorTitle(error as Number) as String {
        if (error == Communications.BLE_CONNECTION_UNAVAILABLE) {
            return "Phone unavailable";
        }
        if (error == Communications.BLE_HOST_TIMEOUT ||
            error == Communications.BLE_SERVER_TIMEOUT ||
            error == Communications.NETWORK_REQUEST_TIMED_OUT) {
            return "Timed out";
        }
        if (error == Communications.BLE_REQUEST_TOO_LARGE) {
            return "Request too large";
        }
        if (error == RESULT_INVALID_RESPONSE) {
            return "Bad data";
        }
        if (error == Communications.INVALID_HTTP_BODY_IN_NETWORK_RESPONSE) {
            return "Bad response";
        }
        if (error < 0) {
            return "Network error";
        }
        return "Source failed";
    }

    public static function getErrorDetail(error as Number) as String {
        if (error == RESULT_INVALID_RESPONSE) {
            return "Invalid pub data";
        }
        if (error == Communications.INVALID_HTTP_BODY_IN_NETWORK_RESPONSE) {
            return "JSON error -400";
        }
        if (error == Communications.NETWORK_REQUEST_TIMED_OUT) {
            return "Timeout -300";
        }
        if (error < 0) {
            return "Code " + error.toString();
        }
        return "HTTP " + error.toString();
    }

    private function requestUrl(url as String) as Void {
        var options = {
            :responseType => Communications.HTTP_RESPONSE_CONTENT_TYPE_JSON
        };
        Communications.makeWebRequest(url, null, options, method(:onResponse));
    }

    public function onResponse(responseCode as Number, data as Dictionary or String or Null) as Void {
        if (!_busy) {
            return;
        }

        if (responseCode == Communications.BLE_CONNECTION_UNAVAILABLE) {
            if (_phoneRetryCount < 1) {
                _phoneRetryCount++;
                _waitingForPhone = true;
                _retryTimer.start(method(:retryAfterBackoff), 5000, false);
            } else {
                finish(null, responseCode);
            }
            return;
        }

        if (responseCode == 404) {
            System.println("Pub map empty: " + _lastRequestKey + " HTTP 404");
            finish([], RESULT_NO_PUBS);
            return;
        }
        if (responseCode != 200) {
            // The Worker caches every radius it successfully queries, so a
            // retry resumes the widening search one budget-safe round at a
            // time instead of repeating the work. Bounded to two retries.
            if (_errorRetryCount < 2) {
                _errorRetryCount++;
                _retryTimer.start(method(:retryAfterBackoff), 6000 * _errorRetryCount, false);
                return;
            }
            finish(null, responseCode);
            return;
        }
        if (!(data instanceof Dictionary)) {
            finish(null, RESULT_INVALID_RESPONSE);
            return;
        }

        var pubs = parseTile(data as Dictionary);
        if (pubs == null) {
            finish(null, RESULT_INVALID_RESPONSE);
            return;
        }
        finish(pubs, RESULT_OK);
    }

    private function parseTile(data as Dictionary) as Array<PubRecord>? {
        if (data["v"] != 1) {
            return null;
        }
        var values = data["p"];
        if (!(values instanceof Array) || values.size() > 10) {
            return null;
        }

        var pubs = [];
        for (var index = 0; index < values.size(); index++) {
            var value = values[index];
            if (!(value instanceof Array) || value.size() != 4) {
                return null;
            }
            var nameValue = value[0];
            var latitudeValue = value[1];
            var longitudeValue = value[2];
            var hoursValue = value[3];
            if ((nameValue != null && !(nameValue instanceof String)) ||
                (!(latitudeValue instanceof Number) && !(latitudeValue instanceof Float)) ||
                (!(longitudeValue instanceof Number) && !(longitudeValue instanceof Float)) ||
                (hoursValue != null && !(hoursValue instanceof String))) {
                return null;
            }
            var name = nameValue as String?;
            var latitude = 0.0 as Float;
            var longitude = 0.0 as Float;
            if (latitudeValue instanceof Float) {
                latitude = latitudeValue as Float;
            } else {
                latitude = (latitudeValue as Number).toFloat();
            }
            if (longitudeValue instanceof Float) {
                longitude = longitudeValue as Float;
            } else {
                longitude = (longitudeValue as Number).toFloat();
            }
            var hours = hoursValue as String?;
            pubs.add(new PubRecord(name, latitude, longitude, hours));
        }
        return pubs;
    }

    public function retryAfterBackoff() as Void {
        _waitingForPhone = false;
        if (_busy && _requestUrl.length() > 0) {
            requestUrl(_requestUrl);
        }
    }

    private function finish(pubs as Array<PubRecord>?, result as Number) as Void {
        _busy = false;
        var callback = _done;
        _done = null;
        if (callback != null) {
            callback.invoke(pubs, result);
        }
    }
}
