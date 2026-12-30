package controller

import (
	"testing"

	admissionv1 "k8s.io/api/admission/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
)

func TestDeletedGroup(t *testing.T) {
	req := admissionv1.AdmissionRequest{
		Name: "team.demo", Operation: admissionv1.Delete,
		Resource:  metav1.GroupVersionResource{Group: "w7panel.com", Version: "v1alpha1", Resource: "appgroups"},
		OldObject: runtime.RawExtension{Raw: []byte(`{"apiVersion":"w7panel.com/v1alpha1","kind":"AppGroup","metadata":{"name":"team.demo","uid":"group-id","labels":{"w7panel.com/namespace":"team"}}}`)},
	}
	if name, err := deletedGroup(&req, "team"); err != nil || name != "team.demo" {
		t.Fatalf("got %q, %v", name, err)
	}
	if name, err := deletedGroup(&req, "default"); err != nil || name != "" {
		t.Fatalf("unexpected cross-space delete: %q, %v", name, err)
	}
	dryRun := true
	for label, change := range map[string]func(*admissionv1.AdmissionRequest){
		"dry-run":          func(r *admissionv1.AdmissionRequest) { r.DryRun = &dryRun },
		"namespaced":       func(r *admissionv1.AdmissionRequest) { r.Namespace = "team" },
		"other operation":  func(r *admissionv1.AdmissionRequest) { r.Operation = admissionv1.Update },
		"other group":      func(r *admissionv1.AdmissionRequest) { r.Resource.Group = "example.org" },
		"different object": func(r *admissionv1.AdmissionRequest) { r.Name = "demo" },
		"no object":        func(r *admissionv1.AdmissionRequest) { r.OldObject.Raw = nil },
		"missing owner label": func(r *admissionv1.AdmissionRequest) {
			r.OldObject.Raw = []byte(`{"apiVersion":"w7panel.com/v1alpha1","kind":"AppGroup","metadata":{"name":"team.demo","uid":"group-id"}}`)
		},
	} {
		t.Run(label, func(t *testing.T) {
			copy := req
			change(&copy)
			if name, _ := deletedGroup(&copy, "team"); name != "" {
				t.Fatal(name)
			}
		})
	}
}
