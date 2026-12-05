package protocol

import "testing"

func TestParseControl(t *testing.T) {
	ok, err := ParseControl([]byte(`{"v":1,"ok":true}`))
	if err != nil || ok.OK == nil || !*ok.OK {
		t.Fatalf("ParseControl(ok) = %+v, %v", ok, err)
	}
	rejected, err := ParseControl([]byte(`{"v":1,"ok":false,"error":"bad token"}`))
	if err != nil || rejected.OK == nil || *rejected.OK || rejected.Error != "bad token" {
		t.Fatalf("ParseControl(rejected) = %+v, %v", rejected, err)
	}
	paired, err := ParseControl([]byte(`{"v":1,"event":"paired"}`))
	if err != nil || !paired.IsEvent("paired") || paired.IsEvent("peer_closed") {
		t.Fatalf("ParseControl(paired) = %+v, %v", paired, err)
	}
	if _, err := ParseControl([]byte(`not json`)); err == nil {
		t.Fatal("ParseControl(bad) must fail")
	}
}
