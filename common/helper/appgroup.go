package helper

import (
	"os"
	"strings"
)

// Site environments share storage with the local manager and Nginx.
func SiteNamespace() string {
	if ns := os.Getenv("POD_NAMESPACE"); ns != "" {
		return ns
	}
	if raw, err := os.ReadFile("/var/run/secrets/kubernetes.io/serviceaccount/namespace"); err == nil {
		if ns := strings.TrimSpace(string(raw)); ns != "" {
			return ns
		}
	}
	return "default"
}

// The CLI accepts both a legacy release name and the complete AppGroup name.
func SiteGroup(name string) string {
	name = strings.ReplaceAll(name, "_", "-")
	ns := SiteNamespace()
	if name == "" || ns == "default" || strings.HasPrefix(name, ns+".") {
		return name
	}
	return ns + "." + name
}
