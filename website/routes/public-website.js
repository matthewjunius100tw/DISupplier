
const express = require('express');
const router = express.Router();

const navigation = [
    { label: 'Home', url: '/' },
    { label: 'Solutions', url: '/solutions' },
    { label: 'Who We Serve', url: '/who-we-serve' },
    { label: 'Pricing', url: '/pricing' },
    { label: 'Our Story', url: '/our-story' },
    { label: 'Join Our Team', url: '/careers' },
    { label: 'Contact Us', url: '/contact' }
];

const features = [
    {
        icon: 'bi-truck',
        title: 'Supplier Management',
        description: 'Centralize supplier profiles, contact information, material offerings and purchasing records.'
    },
    {
        icon: 'bi-shop',
        title: 'Material Marketplace',
        description: 'Explore construction materials, compare supplier prices and review available inventory.'
    },
    {
        icon: 'bi-buildings',
        title: 'Project Management',
        description: 'Organize construction projects, activities, project members and material requirements.'
    },
    {
        icon: 'bi-cart-check',
        title: 'Procurement Management',
        description: 'Manage purchase orders and monitor purchasing activities across multiple projects.'
    },
    {
        icon: 'bi-box-seam',
        title: 'Delivery & Quality Control',
        description: 'Monitor deliveries, verify received quantities and record rejected materials.'
    },
    {
        icon: 'bi-clipboard-data',
        title: 'Supplier Evaluation',
        description: 'Evaluate suppliers based on material quality, delivery reliability and service performance.'
    }
];

const workflow = [
    {
        icon: 'bi-list-check',
        title: '01. Plan',
        description: 'Identify project activities and material requirements.'
    },
    {
        icon: 'bi-cart3',
        title: '02. Procure',
        description: 'Select suppliers and create purchase orders.'
    },
    {
        icon: 'bi-truck',
        title: '03. Receive',
        description: 'Monitor orders and verify materials received on site.'
    },
    {
        icon: 'bi-bar-chart-line',
        title: '04. Evaluate',
        description: 'Review supplier performance to support future purchasing decisions.'
    }
];

const plans = [
    {
        name: 'Basic',
        audience: 'Small contractors',
        price: '583',
        annual: '7,000',
        sixMonth: '4,000',
        discount: '12.5%',
        features: [
            'Up to 50 internal users',
            'Up to 5 active projects',
            'Up to 100 registered suppliers',
            '30 RFQs per month',
            '15 GB storage',
            'Basic supplier evaluation',
            'Basic dashboard and analytics',
            'Email support'
        ]
    },
    {
        name: 'Professional',
        audience: 'Growing contractors',
        price: '1,500',
        annual: '18,000',
        sixMonth: '10,000',
        discount: '10%',
        featured: true,
        features: [
            'Up to 200 internal users',
            'Up to 15 active projects',
            'Up to 500 registered suppliers',
            '150 RFQs per month',
            '50 GB storage',
            'Advanced supplier evaluation',
            'Advanced dashboard and analytics',
            'Priority support'
        ]
    },
    {
        name: 'Enterprise',
        audience: 'Large contractors and developers',
        price: '3,750',
        annual: '45,000',
        sixMonth: '25,000',
        discount: '10%',
        features: [
            'More than 200 internal users',
            'Up to 50 active projects',
            'Up to 2,000 registered suppliers',
            '500 RFQs per month',
            '200 GB storage',
            'Custom supplier performance KPIs',
            'Custom reports and API integration',
            'Dedicated support'
        ]
    }
];

const pages = {

    '/': {
        home: true,
        name: 'Home',
        eyebrow: 'DIGITAL CONSTRUCTION PROCUREMENT',
        headline: 'Smarter Procurement. Better Construction.',
        description: 'Connect your projects, materials, suppliers and procurement activities in one centralized digital platform.',
        primary: 'Explore Our Solutions',
        primaryUrl: '/solutions',
        sections: [
            {
                eyebrow: 'THE CHALLENGE',
                title: 'Construction procurement should not be complicated.',
                description: 'Fragmented spreadsheets, scattered supplier records and manual coordination make construction procurement difficult to manage.',
                items: [
                    {
                        icon: 'bi-files',
                        title: 'Fragmented Information',
                        description: 'Bring scattered supplier and purchasing information into one organized platform.'
                    },
                    {
                        icon: 'bi-clock-history',
                        title: 'Limited Visibility',
                        description: 'Understand procurement progress and material delivery status across your projects.'
                    },
                    {
                        icon: 'bi-graph-up-arrow',
                        title: 'Better Decisions',
                        description: 'Use purchasing records and supplier evaluations to support informed decisions.'
                    }
                ]
            },
            {
                eyebrow: 'OUR SOLUTIONS',
                title: 'Everything you need for connected procurement.',
                description: 'One platform connecting construction teams from material planning to supplier evaluation.',
                items: features
            },
            {
                eyebrow: 'HOW IT WORKS',
                title: 'From material requirements to supplier performance.',
                items: workflow
            }
        ]
    },

    '/solutions': {
        name: 'Solutions',
        eyebrow: 'THE DISUPPLIER PLATFORM',
        headline: 'One platform. Connected procurement.',
        description: 'Simplify construction material procurement and supplier management across your organization.',
        primary: 'View Subscription Plans',
        primaryUrl: '/pricing',
        sections: [
            {
                eyebrow: 'CORE CAPABILITIES',
                title: 'Built around construction procurement.',
                description: 'Explore the core management modules of DISupplier.',
                items: features
            },
            {
                eyebrow: 'CONNECTED WORKFLOW',
                title: 'Manage your entire procurement journey.',
                items: workflow
            },
            {
                eyebrow: 'PRODUCT ROADMAP',
                title: 'Building the next generation of DISupplier.',
                description: 'The following capabilities are planned or under development.',
                items: [
                    {
                        icon: 'bi-people',
                        title: 'Supplier Portal',
                        description: 'Dedicated supplier accounts, purchase order responses and supplier-managed deliveries.'
                    },
                    {
                        icon: 'bi-file-earmark-text',
                        title: 'RFQ & Quotation Management',
                        description: 'Digital quotation requests, supplier responses and structured quotation comparison.'
                    },
                    {
                        icon: 'bi-robot',
                        title: 'Intelligent Analytics',
                        description: 'Future predictive supplier analysis, smart agents and automated recommendations.'
                    },
                    {
                        icon: 'bi-cash-stack',
                        title: 'Financial Management',
                        description: 'Future invoice tracking, payment monitoring and procurement cost analysis.'
                    }
                ]
            }
        ]
    },

    '/who-we-serve': {
        name: 'Who We Serve',
        eyebrow: 'BUILT FOR CONSTRUCTION',
        headline: 'Empowering every construction team.',
        description: 'DISupplier is designed for construction companies managing multiple projects, materials and suppliers.',
        primary: 'Explore Our Plans',
        primaryUrl: '/pricing',
        sections: [
            {
                eyebrow: 'OUR CUSTOMERS',
                title: 'A solution for every stage of growth.',
                items: [
                    {
                        icon: 'bi-house-gear',
                        title: 'Small Contractors',
                        description: 'Organize supplier records, material requirements and purchasing activities without relying on fragmented spreadsheets.'
                    },
                    {
                        icon: 'bi-buildings',
                        title: 'Growing Contractors',
                        description: 'Coordinate procurement across multiple projects and improve collaboration as your business expands.'
                    },
                    {
                        icon: 'bi-building-gear',
                        title: 'Large Contractors & Developers',
                        description: 'Centralize procurement information and support scalable multi-project operations.'
                    }
                ]
            },
            {
                eyebrow: 'YOUR TEAMS',
                title: 'Connecting the people behind every project.',
                items: [
                    {
                        icon: 'bi-person-gear',
                        title: 'Company Administrators',
                        description: 'Manage company accounts, employees and access permissions.'
                    },
                    {
                        icon: 'bi-kanban',
                        title: 'Project Managers',
                        description: 'Coordinate project teams, activities and material requirements.'
                    },
                    {
                        icon: 'bi-cart-check',
                        title: 'Procurement Officers',
                        description: 'Explore suppliers, manage purchasing and monitor procurement progress.'
                    },
                    {
                        icon: 'bi-person-workspace',
                        title: 'Site Engineers',
                        description: 'Update project activities, identify material needs and verify incoming deliveries.'
                    },
                    {
                        icon: 'bi-truck-front',
                        title: 'Suppliers — Coming Soon',
                        description: 'Manage material offerings, respond to purchase orders and coordinate deliveries through a dedicated supplier workspace.'
                    }
                ]
            }
        ]
    },

    '/pricing': {
        name: 'Pricing',
        eyebrow: 'FLEXIBLE SUBSCRIPTIONS',
        headline: 'A plan for every business.',
        description: 'Choose a proposed subscription plan based on your company size, project portfolio and procurement needs.',
        pricing: true,
        plans: plans,
        sections: [
            {
                eyebrow: 'ADDITIONAL SERVICES',
                title: 'Supporting your digital transformation.',
                description: 'Proposed implementation and professional services.',
                items: [
                    {
                        icon: 'bi-gear',
                        title: 'Implementation & Onboarding',
                        description: 'Company configuration, account setup and workflow preparation.'
                    },
                    {
                        icon: 'bi-database-up',
                        title: 'Data Migration',
                        description: 'Support for importing existing supplier and procurement information.'
                    },
                    {
                        icon: 'bi-mortarboard',
                        title: 'Training',
                        description: 'Help your teams understand and adopt digital procurement workflows.'
                    },
                    {
                        icon: 'bi-code-slash',
                        title: 'Custom Integration',
                        description: 'Planned API integrations and customized workflows for business requirements.'
                    }
                ]
            }
        ]
    },

    '/our-story': {
        name: 'Our Story',
        eyebrow: 'DIGITAL IDEA SOLUTION',
        headline: 'We Transform Idea and We Build Quality.',
        description: 'Digital Idea Solution is a digital solutions initiative established in 2026 in Taiwan, with a focus on practical technology and meaningful business value.',
        story: true,
        sections: [
            {
                purpose: true,
                eyebrow: 'OUR PURPOSE',
                title: 'From real challenges to practical solutions.',
                description: 'DISupplier was conceived to address the fragmented processes that construction companies face when managing suppliers, material requirements, purchase orders and deliveries across multiple projects.',
                vision: {
                        icon: 'bi-eye',
                        title: 'Our Vision',
                        description: 'To become a trusted digital solutions company that transforms innovative ideas into high-quality technology solutions that create meaningful value for businesses and society.'
                    },

                items: [
                    {
                        icon: 'bi-lightbulb',
                        title: 'Transform Ideas into Solutions',
                        description: 'Turn innovative ideas and real business needs into practical digital solutions.'
                    },
                    {
                        icon: 'bi-patch-check',
                        title: 'Build with Quality',
                        description: 'Develop reliable, user-friendly and high-quality technology that delivers measurable value.'
                    },
                    {
                        icon: 'bi-graph-up-arrow',
                        title: 'Empower Business Growth',
                        description: 'Help businesses improve efficiency, simplify operations and grow through digital transformation.'
                    }
                ]
            }
        ]
    },

    '/careers': {
        name: 'Join Our Team',
        eyebrow: 'BUILD THE FUTURE WITH US',
        headline: 'Great ideas start with great people.',
        description: 'Help us build practical digital solutions for the construction industry.',
        sections: [
            {
                eyebrow: 'FUTURE OPPORTUNITIES',
                title: 'Find where your talent belongs.',
                description: 'These are planned roles in our organizational development roadmap, not currently confirmed vacancies.',
                items: [
                    {
                        icon: 'bi-code-slash',
                        title: 'Software Engineering',
                        description: 'Build, maintain and improve our digital platforms and system integrations.'
                    },
                    {
                        icon: 'bi-robot',
                        title: 'AI & Data Analytics',
                        description: 'Develop intelligent analytics, predictive models and smart procurement capabilities.'
                    },
                    {
                        icon: 'bi-palette',
                        title: 'Product & UI/UX Design',
                        description: 'Create intuitive digital experiences that address real customer needs.'
                    },
                    {
                        icon: 'bi-briefcase',
                        title: 'Sales & Business Development',
                        description: 'Develop commercial partnerships and support customer acquisition.'
                    },
                    {
                        icon: 'bi-people',
                        title: 'Customer Success',
                        description: 'Support customer onboarding, training and digital adoption.'
                    },
                    {
                        icon: 'bi-headset',
                        title: 'Technical Support',
                        description: 'Support platform reliability and help customers resolve technical issues.'
                    }
                ]
            }
        ]
    },

    '/contact': {
        name: 'Contact Us',
        eyebrow: 'LET US CONNECT',
        headline: 'Let us build something better together.',
        description: 'Explore how DISupplier can support your construction procurement and digital transformation needs.',
        contact: true,
        sections: [
            {
                eyebrow: 'GET IN TOUCH',
                title: 'How can we help?',
                items: [
                    {
                        icon: 'bi-briefcase',
                        title: 'Sales & Subscriptions',
                        description: 'Learn about subscription plans and implementation opportunities.',
                        url: '/pricing',
                        link: 'Explore Pricing'
                    },
                    {
                        icon: 'bi-headset',
                        title: 'Existing Customers',
                        description: 'Access your existing DISupplier account.',
                        url: '/login',
                        link: 'Sign In'
                    },
                    {
                        icon: 'bi-diagram-3',
                        title: 'Business Partnerships',
                        description: 'Explore the vision and purpose behind Digital Idea Solution.',
                        url: '/our-story',
                        link: 'Learn About Us'
                    }
                ]
            }
        ]
    }
};

for (const [url, page] of Object.entries(pages)) {

    router.get(url, (req, res) => {

        res.set('Cache-Control', 'no-store');

        res.render('public-website', {
            ...page,

            title: page.name + ' | DISupplier',

            navigation: navigation.map(item => ({
                ...item,
                active: item.url === url
            })),

            signedIn: Boolean(req.user),

            year: new Date().getFullYear()
        });
    });
}

module.exports = router;
