package helper

import "testing"

func TestSiteGroup(t *testing.T) {
	for _, tc := range []struct{ namespace, name, want string }{
		{"default", "demo", "demo"}, {"default", "one.demo", "one.demo"},
		{"team", "demo", "team.demo"}, {"team", "team.demo", "team.demo"}, {"team", "web_app", "team.web-app"}, {"team", "", ""},
	} {
		t.Setenv("POD_NAMESPACE", tc.namespace)
		if got := SiteGroup(tc.name); got != tc.want {
			t.Errorf("%s %s: got %s", tc.namespace, tc.name, got)
		}
	}
}
